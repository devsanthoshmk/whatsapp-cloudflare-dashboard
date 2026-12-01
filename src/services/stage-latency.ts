export interface StageLatency {
  doWaitMs: number;
  mediaWaitMs: number;
  d1ReadMs: number;
  aiMs: number;
  outboxDispatchMs: number;
  totalMs: number;
}

export async function measureStage<T>(
  stages: StageLatency | undefined,
  stage: 'd1ReadMs' | 'aiMs' | 'outboxDispatchMs',
  operation: () => Promise<T>
): Promise<T> {
  if (!stages) return operation();
  const start = Date.now();
  try {
    return await operation();
  } finally {
    stages[stage] += Math.max(0, Date.now() - start);
  }
}
