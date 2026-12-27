/**
 * Import this first to run a module as the installed app does: Capacitor reads
 * these globals once, when it loads, to decide it is inside a native shell. The
 * bridge answers from memory in place of the iOS and Android plugins.
 */
export const NATIVE_SESSION_TOKEN = "native-session";

export const nativeFiles = new Map<string, string>();

interface FileCall {
  readonly path: string;
  readonly data?: string;
}

const missingFile = () => Promise.reject(new Error("File does not exist"));

export const nativePlugins = {
  Preferences: { get: (): Promise<unknown> => Promise.resolve({ value: NATIVE_SESSION_TOKEN }) },
  Filesystem: {
    writeFile: ({ path, data = "" }: FileCall): Promise<unknown> => {
      nativeFiles.set(path, data);
      return Promise.resolve({ uri: path });
    },
    readFile: ({ path }: FileCall): Promise<unknown> => {
      const data = nativeFiles.get(path);
      return data === undefined ? missingFile() : Promise.resolve({ data });
    },
    deleteFile: ({ path }: FileCall): Promise<unknown> =>
      nativeFiles.delete(path) ? Promise.resolve() : missingFile(),
  },
};

const callPlugin = (plugin: string, method: string, call: FileCall): unknown => {
  // SAFETY: Capacitor only calls plugins listed in PluginHeaders.
  const methods = Object.entries(nativePlugins[plugin as keyof typeof nativePlugins]);
  return new Map<string, (call: FileCall) => Promise<unknown>>(methods).get(method)?.(call);
};

Object.assign(globalThis, {
  CapacitorCustomPlatform: { name: "ios" },
  Capacitor: {
    PluginHeaders: Object.entries(nativePlugins).map(([name, methods]) => ({
      name,
      methods: Object.keys(methods).map((method) => ({ name: method, rtype: "promise" })),
    })),
    nativePromise: callPlugin,
  },
});
