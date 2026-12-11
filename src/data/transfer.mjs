/** Replay up to the source watermark sampled at entry. Offsets belong to the target. */
export async function transfer(source, target, { batchSize = 250 } = {}) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 10000) {
    throw new RangeError('batchSize must be between 1 and 10000');
  }
  const { streamId, head } = await source.watermark();
  if (!streamId || !Number.isSafeInteger(head) || head < 0) throw new Error('Invalid source watermark');
  async function checkPosition(position) {
    if (!Number.isSafeInteger(position) || position < 0) throw new Error('Invalid target position');
    if (position > head) {
      // A competing worker may have sampled a later watermark.
      const current = await source.watermark();
      if (current.streamId !== streamId || !(position <= current.head)) throw new Error('Target ahead of source');
    }
  }
  let cursor = await target.position(streamId);
  await checkPosition(cursor);
  let applied = 0;
  let batches = 0;
  while (cursor < head) {
    const events = await source.readAfter(cursor, head, batchSize);
    if (!events.length || events.length > batchSize ||
        events.some((event, i) => event.seq !== cursor + i + 1 || event.seq > head)) {
      throw new Error(`Incomplete source sequence after ${cursor}`);
    }
    // A stale writer receives the committed position and resumes from there.
    const result = await target.commit(streamId, cursor, events);
    await checkPosition(result.position);
    if (typeof result.applied !== 'boolean' || result.position <= cursor ||
        (result.applied && result.position !== events.at(-1).seq)) {
      throw new Error('Invalid commit acknowledgement');
    }
    if (result.applied) {
      applied += events.length;
      batches++;
    }
    cursor = result.position;
  }
  const confirmed = await target.position(streamId);
  await checkPosition(confirmed);
  if (confirmed < cursor) throw new Error('Commit acknowledgement exceeds stored position');
  return { streamId, head, position: cursor, applied, batches };
}
