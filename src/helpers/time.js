import { setTimeout as delay } from 'node:timers/promises';

export async function sleep(milliseconds) {
  await delay(milliseconds);
}
