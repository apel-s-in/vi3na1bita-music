'use strict';
// Private invitations. Dependencies are the existing signaling/YDB helpers.
module.exports = function privateInvites(d) {
  const {requirePlayer,requireFriendship,kvGet,kvGetBatch,kvPut,kvInsert,kvCompareAndPut,kvDeleteIfPayload,kvPrefixOrdered,payload,now,rid,hash,safe,sanitizeId,enforceRateLimit,sendSystemWebPush,actionRoomCreate,claimAccountGame,releaseAccountGame,bumpInboxHead,chatHeadEnabled} = d;
  const ttl=24*3600000, terminal=new Set(['cancelled','declined','expired','completed']);
  const key=id=>`pi:${sanitizeId(id,100)}`;
  const idx=(p,id)=>`piIndex:${p}:${id}`;
  const slot=p=>`piSlot:${p}`;
  const block=(a,b)=>`piBlock:${a}:${b}`;
  async function blocked(a,b){const m=await kvGetBatch([block(a,b),block(b,a)]);return m.size>0;}
  function view(v,p){const {roomSecret,hostPeerId,guestPeerId,...out}=v;return {...out,role:v.from===p?'sender':'recipient'};}
  async function read(id,p){const row=await kvGet(key(id)),v=payload(row);if(!row||![v.from,v.to].includes(p))throw new Error('private_invite_not_found');return {row,v};}
  async function reserve(p,id,expiresAt){const pk=slot(p);let row=await kvGet(pk);if(row&&payload(row).inviteId===id)return;
    if(row){const previous=await kvGet(key(payload(row).inviteId));if((!previous && now()-Number(payload(row).claimedAt||0)>60000) || (previous&&(terminal.has(payload(previous).status) || payload(previous).expiresAt<=now() || (payload(previous).status==='ready'&&Number(payload(previous).connectUntil||0)<=now()) || (payload(previous).status==='starting'&&now()-Number(payload(previous).startAt||0)>30000)))){await kvDeleteIfPayload(row.pk,row.payload_json);row=null;}}
    if(row)throw new Error('private_invite_player_busy');
    try{await kvInsert({pk,type:'privateInviteSlot',owner:p,expiresAt,data:{inviteId:id,claimedAt:now()}});}catch(e){row=await kvGet(pk);if(!row||payload(row).inviteId!==id)throw new Error('private_invite_player_busy');}
  }
  async function release(p,id){const row=await kvGet(slot(p));if(row&&payload(row).inviteId===id)await kvDeleteIfPayload(row.pk,row.payload_json);}
  async function save(row,v){v={...v,revision:(Number(payload(row).revision)||0)+1,updatedAt:now()};if(!await kvCompareAndPut({row,type:'privateInvite',owner:v.from,expiresAt:v.expiresAt,data:v}))throw new Error('private_invite_conflict');if(chatHeadEnabled)await Promise.all([bumpInboxHead(v.from),bumpInboxHead(v.to)]);return v;}
  async function notify(v,p,text){return sendSystemWebPush({toPlayerId:p,title:'Игровое приглашение',body:text,url:`./?openFriends=1&gameInvite=${encodeURIComponent(v.id)}`,tag:`private-invite-${v.id}`,kind:'GAME_INVITE_V2',fromFriendId:p===v.to?v.from:v.to,gameId:v.gameId,requireInteraction:true});}
  async function indexInvite(v){await Promise.all([v.from,v.to].map(owner=>kvPut({pk:idx(owner,v.id),type:'privateInviteIndex',owner,expiresAt:v.createdAt+ttl,data:{id:v.id}})));if(chatHeadEnabled)await Promise.all([bumpInboxHead(v.from),bumpInboxHead(v.to)]);}
  async function create(event,body){const {playerId:p}=await requirePlayer(event,body);const to=await requireFriendship(p,body.toFriendId);
    if(body.gameId!=='war_hearts')throw new Error('private_invite_game_unsupported');
    await enforceRateLimit({scope:'private_invite',actor:p,limit:10,windowMs:60000});
    if(await blocked(p,to))throw new Error('private_invite_unavailable');
    const requestId=sanitizeId(body.requestId,100);if(!requestId)throw new Error('private_invite_request_required');
    const id=`pi_${hash(`${p}:${requestId}`).slice(0,32)}`,existing=await kvGet(key(id));
    if(existing){const v=payload(existing);if(v.to!==to||v.gameId!==body.gameId)throw new Error('private_invite_request_mismatch');await indexInvite(v);return {ok:true,invite:view(v,p)};}
    const active=payload(await kvGet(`activeGame:${p}`));if(active.roomId){const room=await kvGet(`room:${active.roomId}`);if(room&&payload(room).status!=='closed')throw new Error('private_invite_player_busy');}
    const previousSlot=await kvGet(slot(p));
    if(previousSlot){const previous=payload(await kvGet(key(payload(previousSlot).inviteId)));
      // Повторное нажатие «Пригласить» не создаёт дубль, но и не должно молчать:
      // если первый пуш не дошёл (например, с телефона), получатель оставался без уведомления.
      if(previous.from===p&&previous.to===to&&previous.gameId===body.gameId&&!terminal.has(previous.status)&&previous.expiresAt>now()){
        const delivery=await notify(previous,to,`${previous.fromName} \u043f\u0440\u0438\u0433\u043b\u0430\u0448\u0430\u0435\u0442 \u0432 \u00ab\u0412\u043e\u0439\u043d\u0443 \u0421\u0435\u0440\u0434\u0435\u0446\u00bb`);
        return {ok:true,invite:view(previous,p),reused:true,delivery};
      }
    }
    const at=now(),expiresAt=at+ttl;await reserve(p,id,expiresAt);
    const profile=payload(await kvGet(`profile:${p}`)),toProfile=payload(await kvGet(`profile:${to}`));
    const v={id,from:p,to,toName:safe(toProfile.displayName||'Друг').slice(0,80),fromName:safe(profile.displayName||'Друг').slice(0,80),gameId:body.gameId,status:'pending',revision:1,createdAt:at,updatedAt:at,expiresAt,deferUntil:0};
    try{await kvInsert({pk:key(id),type:'privateInvite',owner:p,expiresAt,data:v});}catch(e){const duplicate=await kvGet(key(id));if(!duplicate)throw e;await indexInvite(payload(duplicate));return {ok:true,invite:view(payload(duplicate),p)};}
    await indexInvite(v);
    const delivery=await notify(v,to,`${v.fromName} приглашает в «Войну Сердец»`);
    return {ok:true,invite:view(v,p),delivery};
  }
  async function get(event,body){const {playerId:p}=await requirePlayer(event,body),{v}=await read(body.inviteId,p);
    if(v.roomId&&!terminal.has(v.status)){const rr=await kvGet(`room:${v.roomId}`);if(!rr||payload(rr).status==='closed')return {ok:true,invite:view({...v,status:'completed'},p)};}
    return {ok:true,invite:view(v,p)};}
  async function list(event,body){
    const {playerId:p,related}=await requirePlayer(event,body,id=>[`inboxHead:${id}`]),prefix=`piIndex:${p}:`;
    let rev='';
    if(chatHeadEnabled&&!safe(body.cursor)){
      rev=safe(payload(related.get(`inboxHead:${p}`)).rev)||await bumpInboxHead(p);
      if(body.revision===rev)return {ok:true,notModified:true,unchanged:true,revision:rev,cursor:'',serverNow:now()};
    }
    const cursor=safe(body.cursor);if(cursor&&!cursor.startsWith(prefix))throw new Error('private_invite_cursor_invalid');
    const rows=await kvPrefixOrdered(prefix,50,cursor);
    const records=await kvGetBatch(rows.map(r=>key(payload(r).id)));
    const candidates=[...records.values()].map(payload).filter(v=>v.id&&[v.from,v.to].includes(p)&&v.expiresAt>now()&&(!terminal.has(v.status)||(['cancelled','declined'].includes(v.status)&&now()-Number(v.updatedAt||v.createdAt)<600000)));
    const rooms=await kvGetBatch(candidates.filter(v=>v.roomId).map(v=>`room:${v.roomId}`));
    const latest=new Map();
    for(const v of candidates){
      if(v.roomId&&!terminal.has(v.status)){const rr=rooms.get(`room:${v.roomId}`),room=payload(rr);
        if(!rr||room.status==='closed'||(room.idleDeadlineAt&&room.idleDeadlineAt<=now())||(!room.guestPlayerId&&Number(v.connectUntil||0)<=now()))continue;
      }
      const old=latest.get(v.from);if(!old||Number(v.createdAt)>Number(old.createdAt)||(v.createdAt===old.createdAt&&v.id>old.id))latest.set(v.from,v);
    }
    const invites=[...latest.values()].sort((a,b)=>b.createdAt-a.createdAt).map(v=>view(v,p));
    const revision=rev||hash(JSON.stringify(invites));
    return {ok:true,unchanged:body.revision===revision,revision,invites:body.revision===revision?undefined:invites,cursor:rows.length===50?rows[rows.length-1].pk:'',serverNow:now()};
  }
  async function cleanupRoom(v){if(!v.roomId)return;const row=await kvGet(`room:${v.roomId}`),room=payload(row);if(!row||room.status==='closed'){await Promise.all([releaseAccountGame(v.from,v.roomId),releaseAccountGame(v.to,v.roomId)]);return;}if(room.rankedMatchId||room.guestPlayerId)throw new Error('private_invite_already_starting');
    if(!await kvCompareAndPut({row,type:'room',owner:v.from,expiresAt:now()+600000,data:{...room,status:'closed',closedAt:now(),closeReason:'private_invite_cancelled'}}))throw new Error('private_invite_conflict');
    await Promise.all([releaseAccountGame(v.from,v.roomId),releaseAccountGame(v.to,v.roomId)]);
  }
  async function respond(event,body){const {playerId:p}=await requirePlayer(event,body);let {row,v}=await read(body.inviteId,p);const op=safe(body.response);await enforceRateLimit({scope:'private_invite_respond',actor:p,limit:30,windowMs:60000});
    if(v.expiresAt<=now())throw new Error('private_invite_expired');
    await requireFriendship(p,p===v.from?v.to:v.from);
    if(op==='cancel'||op==='decline'){
      if((op==='cancel'&&p!==v.from)||(op==='decline'&&p!==v.to))throw new Error('private_invite_wrong_role');
      if(terminal.has(v.status))return {ok:true,invite:view(v,p)};
      if(!['pending','deferred','accepted'].includes(v.status))throw new Error('private_invite_already_starting');
      // Commit the terminal invite state before cleanup so cancel and start race through CAS.
      // If start already moved it to `starting`, cancellation is rejected instead of leaving a room behind.
      v=await save(row,{...v,status:op==='cancel'?'cancelled':'declined',cancelledBy:p,cancelledAt:now()});
      await cleanupRoom(v);
      await Promise.all([release(v.from,v.id),release(v.to,v.id)]);
      // This is the existing cancellation/decline event consumed by both clients.
      await notify(v,p===v.from?v.to:v.from,op==='cancel'?'Приглашение отменено':'Приглашение отклонено');
      return {ok:true,invite:view(v,p)};
    }
    if(await blocked(v.from,v.to))throw new Error('private_invite_unavailable');
    if(op==='remind'){
      if(p!==v.from||!['pending','deferred'].includes(v.status))throw new Error('private_invite_wrong_state');
      if(now()-Number(v.remindedAt||v.createdAt)<300000)throw new Error('private_invite_reminder_cooldown');
      v=await save(row,{...v,remindedAt:now()});await notify(v,v.to,'Напоминание: друг приглашает вас в игру');return {ok:true,invite:view(v,p)};
    }
    if(op==='defer'){
      if(p!==v.to||!['pending','deferred'].includes(v.status))throw new Error('private_invite_wrong_state');
      v=await save(row,{...v,status:'deferred',deferUntil:now()+600000});await notify(v,v.from,'Друг предлагает сыграть через 10 минут');return {ok:true,invite:view(v,p)};
    }
    if(op==='accept'){
      if(p!==v.to)throw new Error('private_invite_wrong_role');if(v.status==='accepted')return {ok:true,invite:view(v,p)};
      if(!['pending','deferred'].includes(v.status))throw new Error('private_invite_wrong_state');
      const activeRow=await kvGet(`activeGame:${p}`),active=payload(activeRow);
      if(active.roomId){
        const activeRoomRow=await kvGet(`room:${active.roomId}`),activeRoom=payload(activeRoomRow);
        if(activeRoomRow&&activeRoom.status!=='closed')throw new Error('private_invite_player_busy');
        if(active.draft?.ranked?.matchId){
          const match=payload(await kvGet(`rankedMatch:${sanitizeId(active.draft.ranked.matchId,120)}`));
          const terminalMatch=['settled','forfeited','disputed','aborted','refunded'].includes(match.status);
          const finalEconomy=['paid','refunded','not_required'].includes(match.economy?.status);
          if(match.matchId&&(!terminalMatch||!finalEconomy))throw new Error('private_invite_player_busy');
        }
        // CAS-delete only the exact stale slot we inspected; never clear a newer owner.
        await kvDeleteIfPayload(activeRow.pk,activeRow.payload_json);
      }
      await reserve(p,v.id,v.expiresAt);
      try{v=await save(row,{...v,status:'accepted',acceptedAt:now()});}catch(e){const latestRow=await kvGet(key(v.id)),latest=payload(latestRow);if(['accepted','starting','ready'].includes(latest.status))return {ok:true,invite:view(latest,p)};await release(p,v.id);throw e;}
      /* Acceptance/readiness is observed by the existing invite coordinator, not OS push. */return {ok:true,invite:view(v,p)};
    }
    if(op==='start'){
      if(p!==v.from)throw new Error('private_invite_wrong_role');if(v.status==='ready')return {ok:true,invite:view(v,p)};
      if(!['accepted','starting'].includes(v.status))throw new Error('private_invite_wrong_state');
      if(v.status==='starting' && now()-v.startAt<30000)throw new Error('private_invite_start_in_progress');
      v=await save(row,{...v,status:'starting',startAt:now(),roomId:v.roomId||rid('room'),roomSecret:v.roomSecret||hash(rid('secret'))});
      let created;
      try{
        created=await actionRoomCreate(event,{gameId:v.gameId,instanceId:`private:${v.id}`},{roomId:v.roomId,roomSecret:v.roomSecret});if(!created.ok)throw new Error(created.reason||'private_invite_room_failed');
        await claimAccountGame(v.to,created.roomId,`private:${v.id}`);
        const latest=await read(v.id,p);
        if(latest.v.status!=='starting'){
          await cleanupRoom({...latest.v,roomId:created.roomId});
          await Promise.all([release(v.from,v.id),release(v.to,v.id)]);
          throw new Error('private_invite_cancelled_during_start');
        }
        const rr=await kvGet(`room:${created.roomId}`),room=payload(rr),deadline=now()+120000;
        if(!await kvCompareAndPut({row:rr,type:'room',owner:v.from,expiresAt:deadline,data:{...room,invitedPlayerId:v.to,privateInviteId:v.id,inviteExpiresAt:deadline}}))throw new Error('private_invite_conflict');
        const latestReady=await read(v.id,p);
        if(latestReady.v.status!=='starting'){
          await cleanupRoom({...latestReady.v,roomId:created.roomId});
          await Promise.all([release(v.from,v.id),release(v.to,v.id)]);
          throw new Error('private_invite_cancelled_during_start');
        }
        v=await save(latestReady.row,{...latestReady.v,status:'ready',roomId:created.roomId,roomSecret:created.roomSecret,hostPeerId:created.hostPeerId,guestPeerId:created.guestPeerId,connectUntil:deadline});
      }catch(e){/* Keep deterministic room reservation for retry after 30 seconds; never allocate a second room on uncertain failure. */ throw e;}
      /* Acceptance/readiness is observed by the existing invite coordinator, not OS push. */return {ok:true,invite:view(v,p)};
    }
    throw new Error('private_invite_response_invalid');
  }
  async function connect(event,body){const {playerId:p}=await requirePlayer(event,body);const {v}=await read(body.inviteId,p);
    if(!['ready','expired'].includes(v.status))throw new Error('private_invite_not_ready');
    if(await blocked(v.from,v.to))throw new Error('private_invite_unavailable');
    const rr=await kvGet(`room:${v.roomId}`),room=payload(rr);if(!rr||room.status==='closed')throw new Error('room_closed');
    if(!room.guestPlayerId && (v.connectUntil||v.expiresAt)<=now())throw new Error('private_invite_not_ready');
    const row=await kvGet(`activeGame:${p}`),active=payload(row),instance=sanitizeId(body.instanceId,120);if(!instance)throw new Error('game_instance_required');
    if(!row||active.roomId!==v.roomId)throw new Error('private_invite_slot_missing');
    if(active.instanceId!==instance){if(active.instanceId!==`private:${v.id}` && body.resume!==true)throw new Error('account_game_owned_elsewhere');if(!await kvCompareAndPut({row,type:'activeGame',owner:p,data:{...active,instanceId:instance}}))throw new Error('private_invite_conflict');}
    await release(p,v.id);
    return {ok:true,role:p===v.from?'host':'guest',peerPlayerId:p===v.from?v.to:v.from,roomId:v.roomId,roomSecret:v.roomSecret,hostPeerId:v.hostPeerId,guestPeerId:v.guestPeerId};
  }
  async function blocks(event,body){const {playerId:p}=await requirePlayer(event,body);const prefix=`piBlock:${p}:`,cursor=safe(body.cursor);if(cursor&&!cursor.startsWith(prefix))throw new Error('private_invite_cursor_invalid');const rows=await kvPrefixOrdered(prefix,50,cursor);return {ok:true,items:rows.map(payload),cursor:rows.length===50?rows[rows.length-1].pk:''};}
  async function setBlock(event,body){const {playerId:p}=await requirePlayer(event,body),friendId=sanitizeId(body.friendId);if(!friendId||friendId===p)throw new Error('friend_required');
    if(body.blocked===false){const r=await kvGet(block(p,friendId));if(r)await kvDeleteIfPayload(r.pk,r.payload_json);}else{await requireFriendship(p,friendId);await kvPut({pk:block(p,friendId),type:'privateInviteBlock',owner:p,data:{friendId,createdAt:now()}});}return {ok:true};}
  return {game_invite_create_v2:create,game_invite_get_v2:get,game_invite_list_v2:list,game_invite_respond_v2:respond,game_invite_connect_v2:connect,game_invite_blocks_v2:blocks,game_invite_block_v2:setBlock};
};
