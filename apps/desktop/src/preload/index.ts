/**
 * Minimal, typed bridge between the sandboxed renderer and the main process.
 * Exposes no Node APIs and never returns secret values (only "is set" flags).
 */
import { contextBridge, ipcRenderer } from 'electron';

const bridge = {
  getConnection: (): Promise<{ baseUrl: string; wsUrl: string; token: string }> => ipcRenderer.invoke('core:connection'),
  secrets: {
    status: (): Promise<Record<string, boolean>> => ipcRenderer.invoke('secrets:status'),
    set: (name: string, value: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke('secrets:set', name, value),
  },
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  onOpenToken: (cb: (mint: string) => void): (() => void) => {
    const listener = (_e: unknown, mint: string) => cb(mint);
    ipcRenderer.on('ui:open-token', listener);
    return () => ipcRenderer.removeListener('ui:open-token', listener);
  },
  onCoreStatus: (cb: (status: string) => void): (() => void) => {
    const listener = (_e: unknown, s: string) => cb(s);
    ipcRenderer.on('core:status', listener);
    return () => ipcRenderer.removeListener('core:status', listener);
  },
};

export type MemeRadarBridge = typeof bridge;
contextBridge.exposeInMainWorld('memeradar', bridge);
