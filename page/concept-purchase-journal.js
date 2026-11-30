// Small durable intent/receipt store. An unresolved bid never expires into
// permission to buy a replacement. One extension worker serializes all tabs.
export const createConceptPurchaseJournal = ({ storage, now = Date.now }) => {
  const key = 'eaData.conceptPurchaseReceipts.v1';
  let queue = Promise.resolve();
  const text = (value, limit = 250) => typeof value === 'string' && value.length > 0 && value.length <= limit;
  const execute = async request => {
    if (!text(request?.contextKey)) throw Error('Missing purchase account context');
    const saved = await storage.get(key);
    if (saved != null && (saved.schema !== 1 || !Array.isArray(saved.receipts))) throw Error('Purchase recovery data is invalid');
    const receipts = saved?.receipts || [];
    const validTrade = row => text(row?.tradeId, 128) ||
      (row?.permit === true && row.tradeId == null && ['pending', 'rejected'].includes(row.status));
    if (receipts.some(row => !text(row?.id, 100) || !text(row?.contextKey) || !validTrade(row) ||
        !Number.isSafeInteger(row?.definitionId) || row.definitionId <= 0 ||
        !Number.isSafeInteger(row?.amount) || row.amount < 200 || row.amount > 15_000_000 ||
        (row.permit === true && (!Number.isSafeInteger(row.maximum) || row.maximum < row.amount || row.maximum > 15_000_000)) ||
        !text(row?.ownerId) || !text(row?.occurrenceId) ||
        !['pending', 'confirmed', 'rejected', 'consumed'].includes(row.status))) throw Error('Purchase recovery data is invalid');
    if (request.action === 'list') return receipts.filter(row => row.contextKey === request.contextKey);
    let next;
    if (request.action === 'prepare') {
      const r = request.receipt;
      const permit = r?.permit === true;
      if (!text(r?.id, 100) || !text(r?.runId, 100) || !text(r?.occurrenceId) || !text(r?.ownerId) ||
          (permit ? r.tradeId != null : !text(r?.tradeId, 128)) ||
          !Number.isSafeInteger(r?.definitionId) || r.definitionId <= 0 ||
          !Number.isSafeInteger(r?.amount) || r.amount < 200 || r.amount > 15_000_000)
        throw Error('Invalid purchase intent');
      const duplicate = receipts.find(row => row.id === r.id);
      if (duplicate) {
        if (duplicate.contextKey !== request.contextKey || Boolean(duplicate.permit) !== permit ||
            (!permit && duplicate.tradeId !== r.tradeId) ||
            duplicate.definitionId !== r.definitionId || (duplicate.maximum ?? duplicate.amount) !== r.amount ||
            duplicate.runId !== r.runId || duplicate.occurrenceId !== r.occurrenceId || duplicate.ownerId !== r.ownerId)
          throw Error('Purchase intent identity changed');
        return { ...duplicate, replayed: true };
      }
      if (receipts.some(row => row.contextKey === request.contextKey && row.definitionId === r.definitionId &&
          row.status === 'pending')) throw Error('A purchase of this player is still unconfirmed');
      if (receipts.some(row => row.contextKey === request.contextKey && row.ownerId === r.ownerId &&
          row.occurrenceId === r.occurrenceId && ['pending', 'confirmed'].includes(row.status)))
        throw Error('This required occurrence already has a purchase allocation');
      if (!permit && receipts.some(row => row.contextKey === request.contextKey && row.tradeId === r.tradeId && row.status !== 'rejected'))
        throw Error('This auction already has a purchase receipt');
      if (receipts.filter(row => ['pending', 'confirmed'].includes(row.status)).length >= 500) throw Error('Purchase recovery requires attention');
      const record = { id: r.id, runId: r.runId, occurrenceId: r.occurrenceId, ownerId: r.ownerId, tradeId: r.tradeId,
        definitionId: r.definitionId, amount: r.amount, maximum: r.amount,
        ...(permit ? { permit: true, tradeId: null } : {}), itemId: r.itemId == null ? null : String(r.itemId).slice(0, 128),
        contextKey: request.contextKey, status: 'pending', createdAt: now(), updatedAt: now() };
      next = [...receipts, record];
    } else if (request.action === 'settle') {
      if (!['pending', 'confirmed', 'rejected'].includes(request.status)) throw Error('Invalid purchase outcome');
      const original = receipts.find(row => row.id === request.id && row.contextKey === request.contextKey);
      if (!original) throw Error('Purchase receipt not found');
      let binding = {};
      if (request.purchase) {
        const p = request.purchase;
        if (!text(p.tradeId, 128) || !Number.isSafeInteger(p.amount) || p.amount < 200 ||
            p.amount > (original.maximum ?? original.amount) ||
            (original.tradeId != null && (original.tradeId !== p.tradeId || original.amount !== p.amount)))
          throw Error('Purchase exceeds or changes its frozen permission');
        binding = { tradeId: p.tradeId, amount: p.amount, itemId: p.itemId == null ? null : String(p.itemId).slice(0, 128) };
      }
      if (request.status === 'confirmed' && !(binding.tradeId || original.tradeId)) throw Error('Confirmed purchase requires an auction identity');
      if (original.status === 'consumed' && request.status === 'confirmed') return original;
      if (original.status !== 'pending' && original.status !== request.status) throw Error('Purchase outcome already settled');
      next = receipts.map(row => row === original ? { ...row, ...binding,
        status: request.status === 'confirmed' && row.completedAt != null ? 'consumed' : request.status, updatedAt: now() } : row);
    } else if (request.action === 'complete') {
      if (!Array.isArray(request.ownerIds) || request.ownerIds.length > 1000 || request.ownerIds.some(id => !text(id)) ||
          !Number.isFinite(request.before) || request.before < 0)
        throw Error('Invalid completed purchase owners');
      next = receipts.map(row => row.contextKey === request.contextKey && request.ownerIds.includes(row.ownerId) &&
          row.createdAt <= request.before && ['pending', 'confirmed'].includes(row.status) ?
        { ...row, status: row.status === 'confirmed' ? 'consumed' : 'pending', completedAt: request.before, updatedAt: now() } : row);
    } else throw Error('Unknown purchase recovery operation');
    const pending = next.filter(row => ['pending', 'confirmed'].includes(row.status));
    const completed = next.filter(row => !['pending', 'confirmed'].includes(row.status)).slice(-200);
    await storage.set(key, { schema: 1, receipts: [...completed, ...pending] });
    return request.action === 'complete' ? { completed: true } : next.find(row => row.id === (request.receipt?.id ?? request.id));
  };
  return { request(request) {
    const result = queue.catch(() => {}).then(() => execute(request));
    queue = result.catch(() => {});
    return result;
  } };
};
