import { expect, it, vi } from 'vitest';
import { ReusableReadableStream } from '../../packages/utils/src/reusable-stream.js';

it('replays standard Web Stream values to independent consumers without Bun-only reader methods', async () => {
  const source = new ReadableStream<number>({ start(controller) {
    controller.enqueue(1); controller.enqueue(2); controller.close();
  } });
  const reusable = new ReusableReadableStream(source);
  const first = reusable.createConsumer();
  const second = reusable.createConsumer();
  const collect = async (consumer: AsyncIterable<number>) => {
    const values: number[] = [];
    for await (const value of consumer) values.push(value);
    return values;
  };
  expect(await collect(first)).toEqual([1, 2]);
  expect(await collect(second)).toEqual([1, 2]);
});

it('cancels a standard reader and wakes a waiting consumer', async () => {
  const cancel = vi.fn();
  const reusable = new ReusableReadableStream(new ReadableStream<number>({ cancel }));
  const consumer = reusable.createConsumer();
  const pending = consumer.next();
  await reusable.cancel();
  expect(await pending).toEqual({ done: true, value: undefined });
  expect(cancel).toHaveBeenCalledTimes(1);
});
