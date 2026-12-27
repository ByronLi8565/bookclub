import { startWorker } from "../src/worker.ts";

export default async function setup(): Promise<() => void> {
  const worker = await startWorker("wrangler");
  return () => worker.stop();
}
