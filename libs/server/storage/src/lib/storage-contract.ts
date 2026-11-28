import { InvalidStorageKeyError, InvalidStorageRangeError, type MediaStorage, type StoredStream } from './media-storage';

/** The stream of a read that must have found its key; a missing one fails the test with a message, not a TypeError. */
export function streamOf(got: StoredStream | null): StoredStream['stream'] {
  if (!got) throw new Error('expected the key to be stored');
  return got.stream;
}

async function read(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}

/**
 * The behaviour every MediaStorage adapter must show (AD-18). `factory` returns
 * a fresh, empty storage for each test and a `cleanup` that removes it. Uses
 * the test runner's globals, so call it from a spec file.
 */
export function describeStoragePortContract(
  name: string,
  factory: () => Promise<{ storage: MediaStorage; cleanup: () => Promise<void> }>,
): void {
  describe(`${name} storage port contract`, () => {
    let storage: MediaStorage;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ storage, cleanup } = await factory());
    });
    afterEach(async () => cleanup());

    it('puts, gets, replaces and deletes by key; a missing key reads as null', async () => {
      expect(await storage.get('tales/a.png')).toBeNull();
      await storage.put('tales/a.png', Buffer.from([1, 2, 3]));
      expect(await storage.get('tales/a.png')).toEqual(Buffer.from([1, 2, 3]));
      await storage.put('tales/a.png', Buffer.from('two'));
      expect((await storage.get('tales/a.png'))?.toString()).toBe('two');
      await storage.delete('tales/a.png');
      expect(await storage.get('tales/a.png')).toBeNull();
      await expect(storage.delete('tales/a.png')).resolves.toBeUndefined();
    });

    it('stores a stream, and nothing when the stream fails', async () => {
      await storage.putStream(
        'tales/s.png',
        (async function* () {
          yield Buffer.from('one ');
          yield new Uint8Array(Buffer.from('two'));
        })(),
      );
      expect((await storage.get('tales/s.png'))?.toString()).toBe('one two');
      const failure = new Error('source broke off');
      await expect(
        storage.putStream(
          'tales/f.png',
          (async function* () {
            yield Buffer.from('x');
            throw failure;
          })(),
        ),
      ).rejects.toBe(failure);
      expect(await storage.get('tales/f.png')).toBeNull();
    });

    it('stat gives size, time and a validator that changes when bytes are replaced', async () => {
      expect(await storage.stat('tales/a.png')).toBeNull();
      await storage.put('tales/a.png', Buffer.from('one'));
      const first = await storage.stat('tales/a.png');
      expect(first?.size).toBe(3);
      expect(first?.modifiedAt).toBeInstanceOf(Date);
      expect(first?.validator).toBeTruthy();
      await storage.put('tales/a.png', Buffer.from('three'));
      const second = await storage.stat('tales/a.png');
      expect(second?.size).toBe(5);
      expect(second?.validator).not.toBe(first?.validator);
    });

    it('streams a whole object and answers null for a missing key', async () => {
      expect(await storage.getStream('tales/missing.png')).toBeNull();
      await storage.put('tales/a.bin', Buffer.from('0123456789'));
      const got = await storage.getStream('tales/a.bin');
      expect(got).toMatchObject({ size: 10, start: 0, end: 9 });
      expect((await read(streamOf(got))).toString()).toBe('0123456789');
    });

    it('streams a range, clamping an end past the size', async () => {
      await storage.put('tales/a.bin', Buffer.from('0123456789'));
      const inner = await storage.getStream('tales/a.bin', { start: 2, end: 4 });
      expect(inner).toMatchObject({ size: 10, start: 2, end: 4 });
      expect((await read(streamOf(inner))).toString()).toBe('234');
      const open = await storage.getStream('tales/a.bin', { start: 3 });
      expect(open).toMatchObject({ start: 3, end: 9 });
      expect((await read(streamOf(open))).toString()).toBe('3456789');
      const past = await storage.getStream('tales/a.bin', { start: 8, end: 500 });
      expect(past).toMatchObject({ start: 8, end: 9 });
      expect((await read(streamOf(past))).toString()).toBe('89');
    });

    it('rejects a range that selects no bytes', async () => {
      await storage.put('tales/a.bin', Buffer.from('0123456789'));
      await expect(storage.getStream('tales/a.bin', { start: 10 })).rejects.toBeInstanceOf(InvalidStorageRangeError);
      await expect(storage.getStream('tales/a.bin', { start: 4, end: 3 })).rejects.toBeInstanceOf(InvalidStorageRangeError);
    });

    it('reads an empty object as an empty stream and refuses any range on it', async () => {
      await storage.put('tales/empty.bin', Buffer.alloc(0));
      const got = await storage.getStream('tales/empty.bin');
      expect(got?.size).toBe(0);
      expect((await read(streamOf(got))).length).toBe(0);
      await expect(storage.getStream('tales/empty.bin', { start: 0 })).rejects.toBeInstanceOf(InvalidStorageRangeError);
    });

    it('lists keys by string prefix, nested, sorted, with size and time', async () => {
      await storage.put('tales/b.png', Buffer.from('bb'));
      await storage.put('tales/ab.png', Buffer.from('a'));
      await storage.put('tales/sub/c.png', Buffer.from('ccc'));
      await storage.put('media/x.png', Buffer.from('x'));
      const keys = async (prefix: string) => (await storage.listByPrefix(prefix)).map((e) => e.key);
      expect(await keys('tales/')).toEqual(['tales/ab.png', 'tales/b.png', 'tales/sub/c.png']);
      expect(await keys('tales/a')).toEqual(['tales/ab.png']);
      expect(await keys('tales/sub/')).toEqual(['tales/sub/c.png']);
      expect(await keys('')).toEqual(['media/x.png', 'tales/ab.png', 'tales/b.png', 'tales/sub/c.png']);
      expect(await keys('none/')).toEqual([]);
      const [entry] = await storage.listByPrefix('tales/b');
      expect(entry).toMatchObject({ key: 'tales/b.png', size: 2 });
      expect(entry.modifiedAt).toBeInstanceOf(Date);
    });

    it('deletes by prefix and counts what it removed', async () => {
      await storage.put('tales/a.png', Buffer.from('a'));
      await storage.put('tales/sub/b.png', Buffer.from('b'));
      await storage.put('media/x.png', Buffer.from('x'));
      expect(await storage.deleteByPrefix('tales/')).toBe(2);
      expect(await storage.deleteByPrefix('tales/')).toBe(0);
      expect(await storage.get('tales/a.png')).toBeNull();
      expect(await storage.get('media/x.png')).not.toBeNull();
    });

    it.each(['../x', 'tales/../x', '/etc/passwd', 'a\\b', 'tales//a'])('refuses the key %j', async (key) => {
      await expect(storage.put(key, Buffer.from('x'))).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.get(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.stat(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.getStream(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.delete(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    });

    it.each(['../x', '/etc', 'a\\b', 'tales/../x'])('refuses the prefix %j', async (prefix) => {
      await expect(storage.listByPrefix(prefix)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.deleteByPrefix(prefix)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    });
  });
}
