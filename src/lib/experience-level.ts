export type StudentLevel = {
  level: number;
  earnedInLevel: number;
  requiredForNextLevel: number;
  totalForLevel: number;
  totalForNextLevel: number;
  progress: number;
};

export function calculateLevel(totalXp: number): StudentLevel {
  const xp = BigInt(Number.isSafeInteger(totalXp) && totalXp >= 0 ? totalXp : 0);
  let level = 0, spent = BigInt(0), cost = BigInt(500);
  while (xp >= spent + cost) {
    spent += cost;
    level++;
    cost = (cost * BigInt(5) + BigInt(3)) / BigInt(4);
  }
  const earnedInLevel = Number(xp - spent), requiredForNextLevel = Number(cost);
  return {
    level, earnedInLevel, requiredForNextLevel,
    totalForLevel: Number(spent), totalForNextLevel: Number(spent + cost),
    progress: earnedInLevel / requiredForNextLevel,
  };
}
