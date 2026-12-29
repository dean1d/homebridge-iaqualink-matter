import type { API, Logger } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';
import type { IAquaLinkProvider } from '../src/api/provider.js';
import { IAquaLinkPlatform } from '../src/platform.js';
import type { EquipmentState, IAquaLinkConfig } from '../src/types.js';

function platformWith(zone: EquipmentState) {
  const provider = {
    getSnapshot: vi.fn(async () => ({
      systemName: 'Pool', controllerType: 'RS-6', updatedAt: '', equipment: [structuredClone(zone)],
    })),
    setLightProgram: vi.fn(async () => undefined),
    setBrightness: vi.fn(async () => undefined),
  };
  const api = {
    hap: { Service: {}, Characteristic: {}, uuid: { generate: (value: string) => value } },
    isMatterEnabled: () => false, on: vi.fn(),
  } as unknown as API;
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as Logger;
  const platform = new IAquaLinkPlatform(log, { username: '', password: '' } as IAquaLinkConfig, api);
  // Skip accessory discovery, which needs a full HAP API.
  Object.assign(platform, { provider: provider as unknown as IAquaLinkProvider, discovered: true });
  return { platform, provider };
}

describe('Infinite WaterColors color requests', () => {
  const zone: EquipmentState = {
    id: 'icl-1', name: 'Pool Lights', kind: 'light', available: true, on: true, brightness: 45,
    lightProgram: 'Alpine White', metadata: { icl: true, zoneId: '1' },
  };

  it('sends only the last color of a burst', async () => {
    const { platform, provider } = platformWith(zone);
    await Promise.all(['Sky Blue', 'Cobalt Blue', 'Violet', 'Violet'].map((program) => platform.setIclProgram('icl-1', program)));
    expect(provider.setLightProgram.mock.calls).toEqual([['icl-1', 'Violet', undefined]]);
  });

  it('keeps a brightness that was just set while the cloud still reports the old one', async () => {
    const { platform, provider } = platformWith(zone);
    await platform.setBrightness('icl-1', 80);
    await platform.setIclProgram('icl-1', 'Magenta');
    expect(provider.setLightProgram).toHaveBeenCalledWith('icl-1', 'Magenta', 80);
  });

  it('sends a color again after the zone was turned off', async () => {
    const { platform, provider } = platformWith(zone);
    await platform.setIclProgram('icl-1', 'Magenta');
    await platform.setBrightness('icl-1', 0);
    await platform.setIclProgram('icl-1', 'Magenta');
    expect(provider.setLightProgram).toHaveBeenCalledTimes(2);
  });
});
