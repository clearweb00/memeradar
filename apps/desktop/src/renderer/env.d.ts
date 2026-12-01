import type { MemeRadarBridge } from '../preload/index';

declare global {
  interface Window {
    memeradar: MemeRadarBridge;
  }
}

export {};
