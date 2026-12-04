import { describe, expect, it } from 'vitest';
import { buildLinks, loadConfig, parsePublicPorts } from '../server/config.js';

describe('config', () => {
  it('parses PUBLIC_PORTS and skips invalid entries', () => {
    expect(parsePublicPorts('jellyfin=8096, seerr=5055,bad,x=99999,=1')).toEqual([
      { id: 'jellyfin', port: 8096 },
      { id: 'seerr', port: 5055 },
    ]);
  });
  it('builds links in a fixed order and accepts a scheme in PUBLIC_HOST', () => {
    const links = buildLinks('https://media.example.org/', 'deluge=8112,jellyfin=8096');
    expect(links.map((l) => l.id)).toEqual(['jellyfin', 'deluge']);
    expect(links[0].url).toBe('https://media.example.org:8096/');
  });
  it('treats MOCK=0 and empty as off', () => {
    expect(loadConfig({ MOCK: '0' }).mock).toBe(false);
    expect(loadConfig({}).mock).toBe(false);
    expect(loadConfig({ MOCK: '1' }).mock).toBe(true);
    expect(loadConfig({}).port).toBe(8088);
  });
});
