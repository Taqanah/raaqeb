/** The CPU time the work took, in milliseconds: this process's own clock, so a busy machine does not move it. */
export function cpuMsOf(work: () => unknown): number {
  const before = process.cpuUsage();
  work();
  const { system, user } = process.cpuUsage(before);
  return (system + user) / 1000;
}
