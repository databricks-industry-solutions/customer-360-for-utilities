// The territory Web Worker: holds the
// territory's typed arrays off the main thread and answers aggregate and dots
// requests, latest wins per channel. All logic is in territoryService.ts; the
// client side (useTerritory) creates it with
//   new Worker(new URL("./map/territoryWorker.ts", import.meta.url), { type: "module" })
/// <reference lib="webworker" />
import { type Request, TerritoryService } from "./territoryService";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const service = new TerritoryService((reply, transfer) => scope.postMessage(reply, transfer ?? []));
scope.onmessage = (e: MessageEvent<Request>) => service.handle(e.data);
