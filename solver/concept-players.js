export const isConceptPlayer = (player) =>
  Boolean(
    player?.isConcept === true ||
      player?.concept === true ||
      player?.source === "concept" ||
      (typeof player?.id === "string" && player.id.startsWith("concept:")),
  );

export const getConceptUsageMetrics = (solution) => {
  const list = Array.isArray(solution) ? solution : [];
  const conceptPlayers = list.filter(isConceptPlayer);
  return {
    conceptCount: conceptPlayers.length,
    conceptDefinitionIds: conceptPlayers
      .map((player) => player?.definitionId ?? null)
      .filter((id) => id != null),
    conceptPlayerIds: conceptPlayers
      .map((player) => player?.id ?? null)
      .filter((id) => id != null),
  };
};
// Native namespaces remain separate. Shared aliases connect versions even
// when one snapshot omits an icon or database field; no provider ID arithmetic.
export const getPlayerIdentityKeys = player => {
  const keys = [];
  if (player?.solverIdentityKey) keys.push(`resolved:${player.solverIdentityKey}`);
  for (const [field, prefix] of [['databaseId', 'database'], ['iconId', 'icon'], ['assetId', 'asset']]) {
    const value = Number(player?.[field]);
    if (Number.isSafeInteger(value) && value > 0) keys.push(`${prefix}:${value}`);
  }
  const definition = player?.definitionId ?? player?.defId;
  if (definition != null) keys.push(`definition:${definition}`);
  else if (player?.id != null) keys.push(`item:${player.id}`);
  return keys;
};

export const getPlayerIdentityKey = player => player?.solverIdentityKey ?? getPlayerIdentityKeys(player)[0] ?? null;

export const resolvePlayerIdentities = players => {
  const parents = players.map((_, i) => i), keys = players.map(getPlayerIdentityKeys), first = new Map();
  const root = i => { while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; } return i; };
  keys.forEach((list, i) => {
    for (const key of list) {
      if (first.has(key)) parents[root(i)] = root(first.get(key));
      else first.set(key, i);
    }
  });
  const names = new Map();
  keys.forEach((list, i) => {
    const group = root(i), key = list.filter(k => !k.startsWith('resolved:')).sort()[0] ?? list[0] ?? `row:${i}`;
    if (!names.has(group) || key < names.get(group)) names.set(group, key);
  });
  return new Map(players.map((player, i) => [player, names.get(root(i))]));
};
