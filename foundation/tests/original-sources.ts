// Read at most four immutable Git blobs at once. Reap the whole group before
// yielding in tree order so any assertion or read failure leaves no live child.
export async function* originalSources(root: string, pin: string, paths: string[]) {
  async function read(stream: ReadableStream<Uint8Array>) {
    return Buffer.from(await new Response(stream).arrayBuffer());
  }
  for (let offset = 0; offset < paths.length; offset += 4) {
    const group = await Promise.allSettled(paths.slice(offset, offset + 4).map(async path => {
      const child = Bun.spawn(['git', 'show', `${pin}:${path}`], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exit] = await Promise.allSettled([read(child.stdout), read(child.stderr), child.exited]);
      if (exit.status === 'rejected') { throw exit.reason; }
      if (stdout.status === 'rejected') { throw stdout.reason; }
      if (stderr.status === 'rejected') { throw stderr.reason; }
      return { path, original: { exitCode: exit.value, stdout: stdout.value } };
    }));
    for (const result of group) {
      if (result.status === 'rejected') { throw result.reason; }
      yield result.value;
    }
  }
}
