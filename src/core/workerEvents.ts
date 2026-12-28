/** Some WebViews dispatch messageerror without an onmessageerror property. */
export function onWorkerMessageError(worker: Worker, handle: () => void) {
  if (typeof worker.addEventListener === "function") {
    worker.addEventListener("messageerror", handle);
    return () => worker.removeEventListener("messageerror", handle);
  }
  worker.onmessageerror = handle;
  return () => { worker.onmessageerror = null; };
}
