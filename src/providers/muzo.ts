import type { QobuzProvider } from '../types.js';

export class MuzoProvider implements QobuzProvider {
  async search(): Promise<never[]> { return []; }
  async getStream(): Promise<null> { return null; }
}
