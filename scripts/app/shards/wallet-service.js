import { requestSocialAction } from '../../core/social-session.js';

const emptyWallet = () => ({ available: false, version: 0, shards: 0, locked: 0,
  spendable: 0, earned: 0, spent: 0, purchasedAvatarIds: [], purchasedAvatars: [],
  purchases: [], history: [], updatedAt: 0 });

class ShardWalletService {
  constructor() {
    this.wallet = emptyWallet();
    this.catalog = [];
    this.loading = null;
    this.mutation = null;
    this.pendingPurchases = new Map();
    this.epoch = 0;
    this.detailsAt = 0;
    this.accountId = this.readAccountId();
  }

  readAccountId() {
    const profile = window.YandexAuth?.getProfile?.() || {};
    return String(profile.yandexId || profile.id || '');
  }

  isAuthorized() {
    return window.YandexAuth?.getSessionStatus?.() === 'active' && window.YandexAuth?.isTokenAlive?.();
  }

  getSnapshot() {
    return { ...this.wallet,
      purchasedAvatarIds: [...this.wallet.purchasedAvatarIds],
      purchasedAvatars: this.wallet.purchasedAvatars.map(item => ({ ...item })),
      purchases: this.wallet.purchases.map(item => ({ ...item })),
      history: this.wallet.history.map(item => ({ ...item })) };
  }

  getCatalog() { return this.catalog.map(item => ({ ...item })); }

  emit(reason = 'refresh') {
    window.dispatchEvent(new CustomEvent('shards:wallet-updated', {
      detail: { reason, wallet: this.getSnapshot(), catalog: this.getCatalog() }
    }));
  }

  ingest(wallet, { catalog = null, reason = 'server_result' } = {}) {
    if (!wallet || typeof wallet !== 'object' || Array.isArray(wallet)) return this.getSnapshot();
    // Older responses may arrive after a completed purchase/refund.
    if (this.wallet.available && Number(wallet.updatedAt) < Number(this.wallet.updatedAt)) return this.getSnapshot();
    const history = Array.isArray(wallet.history) ? wallet.history : this.wallet.history;
    if (Number(wallet.updatedAt) > Number(this.wallet.updatedAt) && !Array.isArray(wallet.history)) this.detailsAt = 0;
    this.wallet = { ...emptyWallet(), ...wallet, history, purchases: Array.isArray(wallet.purchases) ? wallet.purchases : this.wallet.purchases, available: wallet.available === true };
    const items = Array.isArray(wallet.catalog) ? wallet.catalog : catalog;
    if (Array.isArray(items)) this.catalog = items.map(item => ({ ...item }));
    if (Array.isArray(wallet.history)) this.detailsAt = Date.now();
    this.emit(reason);
    return this.getSnapshot();
  }

  reset(reason = 'logout') {
    this.epoch++;
    this.wallet = emptyWallet();
    this.catalog = [];
    this.loading = null;
    this.mutation = null;
    this.pendingPurchases.clear();
    this.detailsAt = 0;
    this.emit(reason);
  }

  async refresh({ force = false } = {}) {
    if (!this.isAuthorized()) { this.reset('unauthorized'); return this.getSnapshot(); }
    if (this.loading) return this.loading;
    if (!force && this.catalog.length && Date.now() - this.detailsAt < 30000) return this.getSnapshot();
    const epoch = this.epoch;
    const pending = requestSocialAction('wallet_get', {})
      .then(result => epoch === this.epoch ? this.ingest(result?.wallet, {
        catalog: result?.catalog, reason: 'refresh'
      }) : this.getSnapshot())
      .finally(() => { if (this.loading === pending) this.loading = null; });
    this.loading = pending;
    return pending;
  }

  async mutate(action, body, reason) {
    if (!this.isAuthorized()) throw new Error('wallet_auth_required');
    if (this.mutation) throw new Error('wallet_operation_pending');
    const epoch = this.epoch;
    const pending = requestSocialAction(action, body);
    this.mutation = pending;
    try {
      const result = await pending;
      if (epoch !== this.epoch) throw new Error('wallet_account_changed');
      if (result?.ok !== true) throw new Error(result?.reason || 'wallet_operation_failed');
      if (result?.wallet) this.ingest(result.wallet, { reason });
      return result;
    } finally { if (this.mutation === pending) this.mutation = null; }
  }

  async purchaseAvatar(item, { confirmed = false } = {}) {
    if (!confirmed || !item?.id || !item.quote) throw new Error('wallet_confirmation_required');
    let pending = this.pendingPurchases.get(item.id);
    if (!pending || pending.quote !== item.quote) {
      pending = { itemId: item.id, purchaseId: `purchase_${crypto.randomUUID()}`,
        confirmed: true, expectedPrice: item.price, quote: item.quote,
        generation: item.generation, expiresAt: item.expiresAt };
      this.pendingPurchases.set(item.id, pending);
    }
    // Keep the same operation ID after a network failure; retry cannot debit twice.
    const result = await this.mutate('wallet_purchase_avatar', pending, 'purchase');
    this.pendingPurchases.delete(item.id);
    return result;
  }

  async refundAvatar(purchase, { confirmed = false } = {}) {
    if (!confirmed || !purchase?.purchaseId) throw new Error('wallet_confirmation_required');
    const epoch = this.epoch;
    const result = await this.mutate('wallet_refund_avatar', {
      itemId: purchase.itemId, purchaseId: purchase.purchaseId, confirmed: true
    }, 'refund');
    const item = this.catalog.find(row => row.id === purchase.itemId);
    try {
      const { metaDB } = await import('../../analytics/meta-db.js');
      const row = await metaDB.getGlobal('user_profile');
      if (epoch !== this.epoch) return result;
      if (item && row?.value?.avatar === item.avatar) {
        const profile = { ...row.value, avatar: '😎', updatedAt: Date.now() };
        await metaDB.setGlobal('user_profile', profile);
        window.eventLogger?.log?.('PROFILE_UPDATED', null, { field: 'avatar', reset: true, value: profile.avatar });
      }
    } catch { /* The server refund is complete even if local profile storage is unavailable. */ }
    return result;
  }
}

export const shardWallet = new ShardWalletService();
window.ShardWallet = shardWallet;
window.addEventListener('yandex:auth:changed', event => {
  const nextId = String(event.detail?.profile?.yandexId || event.detail?.profile?.id || shardWallet.readAccountId());
  if (event.detail?.status !== 'active' || (shardWallet.accountId && nextId && shardWallet.accountId !== nextId)) shardWallet.reset('auth_changed');
  shardWallet.accountId = nextId;
  if (event.detail?.status === 'active') shardWallet.refresh().catch(() => null);
});
export default shardWallet;
