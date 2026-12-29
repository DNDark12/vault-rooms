// jsdom brings its own typed arrays; the relay compares with Node's.
(globalThis as any).Uint8Array = Object.getPrototypeOf(Buffer);
(globalThis as any).ArrayBuffer = new (Object.getPrototypeOf(Buffer))(1).buffer.constructor;
