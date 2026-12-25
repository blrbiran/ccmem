/**
 * Whoever reads this process's output may stop before it ends: `ccmem ... | head`, a host that quits while its hook runs,
 * a log reader that dies under the daemon. That is a normal end of output, not a failure, but the EPIPE it leaves is an
 * uncaught exception on a stream with no listener. With this the rest of the output is dropped and the process finishes
 * its work with its own status. Any other error on the streams still fails as before. Called once, before the first write,
 * by each process of ours: the CLI, the hook and the daemon.
 */
export function ignoreClosedPipes() {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error) => {
      if (error?.code !== 'EPIPE') throw error;
    });
  }
}
