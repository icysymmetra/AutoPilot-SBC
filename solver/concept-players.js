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
