export const createGameScreenWake = ({onStatus=()=>{},nav=navigator,doc=document,win=window}={}) => {
 let wanted=false,sentinel=null,pending=null,destroyed=false,retryAt=0,retryTimer=0;
 const status=value=>{try{onStatus(value);}catch{}};
 const release=()=>{const old=sentinel;sentinel=null;if(old)Promise.resolve(old.release()).catch(()=>{});};
 const acquire=async()=>{
  if(destroyed||!wanted||doc.hidden||sentinel||pending)return;
  if(!nav.wakeLock?.request){status('unsupported');return;}
  if(Date.now()<retryAt)return;
  pending=(async()=>{try{
   const lock=await nav.wakeLock.request('screen');
   if(destroyed||!wanted||doc.hidden){await lock.release();return;}
   sentinel=lock;status('held');
   lock.addEventListener('release',()=>{if(sentinel===lock)sentinel=null;status('released');retryAt=Date.now()+3000;clearTimeout(retryTimer);if(wanted&&!doc.hidden&&!destroyed)retryTimer=setTimeout(()=>void acquire(),3100);});
  }catch{retryAt=Date.now()+15000;status('denied');}})();
  try{await pending;}finally{pending=null;}
 };
 const visible=()=>{if(doc.hidden){release();return;}retryAt=0;void acquire();};
 const gesture=()=>void acquire();
 doc.addEventListener('visibilitychange',visible);win.addEventListener('pageshow',visible);
 doc.addEventListener('pointerdown',gesture,{passive:true});
 return {setActive(active){wanted=active===true;if(wanted)void acquire();else release();},
  destroy(){clearTimeout(retryTimer);destroyed=true;wanted=false;release();doc.removeEventListener('visibilitychange',visible);win.removeEventListener('pageshow',visible);doc.removeEventListener('pointerdown',gesture);}};
};
