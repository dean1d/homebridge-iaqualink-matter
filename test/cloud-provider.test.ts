import type { Logger } from 'homebridge';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  CloudAuthenticationError,
  CloudIAquaLinkProvider,
  CloudRequestError,
} from '../src/api/cloud-provider.js';

const fixture = (name: string): unknown => JSON.parse(readFileSync(
  fileURLToPath(new URL(`fixtures/${name}.json`, import.meta.url)),
  'utf8',
));
const login = fixture('login');
const systems = fixture('systems');
const home = fixture('home');
const devices = fixture('devices');

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function logger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;
}

function provider(fetchMock: ReturnType<typeof vi.fn>, overrides = {}) {
  return new CloudIAquaLinkProvider(logger(), 'owner@example.invalid', 'fixture-password', {
    fetch: fetchMock as typeof fetch,
    sleep: vi.fn(async () => undefined),
    now: () => 1_750_000_000_000,
    ...overrides,
  });
}

describe('CloudIAquaLinkProvider', () => {
  const iclDevices = {
    icl_info_list: [
      { zoneId: 'zone-pool', zoneName: 'Pool Lights', zoneStatus: 'off', dim_level: '45' },
      { zoneId: 'zone-spa', zoneName: 'Spa Lights', zoneStatus: 'on', dim_level: '40' },
      { zoneId: 'zone-pool', zoneName: 'Duplicate', zoneStatus: 'on', dim_level: '100' },
      { zoneName: 'Missing ID', zoneStatus: 'off' },
      { zoneId: 'blank-level', zoneName: 'Blank Level', zoneStatus: 'off', dim_level: '' },
      { zoneId: 'bad-level', zoneName: 'Bad Level', zoneStatus: 'off', dim_level: '101' },
    ],
  };
  const scenes = { onetouch_screen: [
    { onetouch_1: [{ status: '1' }, { state: '0' }, { label: 'All OFF' }] },
    { onetouch_2: [{ status: '1' }, { state: '1' }, { label: 'Spa Mode' }] },
    { onetouch_3: [{ status: '1' }, { state: '0' }, { label: 'Clean Mode' }] },
    { onetouch_4: [{ status: '0' }, { state: '0' }, { label: 'ONETOUCH 4' }] },
  ] };

  it('discovers RS-485 ICL zones without devices_screen and preserves names, IDs and brightness', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login)).mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home)).mockResolvedValueOnce(response(iclDevices));
    const snapshot = await provider(fetchMock).getSnapshot();
    expect(snapshot.equipment.filter((item) => item.id.startsWith('icl-'))).toHaveLength(4);
    expect(snapshot.equipment.find((item) => item.id === 'icl-zone-pool')).toMatchObject({
      name: 'Pool Lights', kind: 'light', on: false, brightness: 45, metadata: { icl: true, zoneId: 'zone-pool' },
    });
    expect(snapshot.equipment.find((item) => item.id === 'icl-zone-spa')).toMatchObject({
      name: 'Spa Lights', on: true, brightness: 40,
    });
    expect(snapshot.equipment.find((item) => item.id === 'icl-zone-pool')).not.toHaveProperty('lightPrograms');
    for (const id of ['icl-blank-level', 'icl-bad-level']) {
      expect(snapshot.equipment.find((item) => item.id === id)).not.toHaveProperty('brightness');
    }
  });

  it('discovers configured OneTouch scenes independently of equipment labels', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login)).mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response({ ...home as object, onetouch: true }))
      .mockResolvedValueOnce(response(devices)).mockResolvedValueOnce(response(scenes));
    const snapshot = await provider(fetchMock).getSnapshot();
    expect(snapshot.equipment.filter((item) => item.id.startsWith('onetouch-'))).toMatchObject([
      { id: 'onetouch-1', name: 'OneTouch All OFF', on: false, metadata: { readOnly: true } },
      { id: 'onetouch-2', name: 'OneTouch Spa Mode', on: true },
      { id: 'onetouch-3', name: 'OneTouch Clean Mode', on: false },
    ]);
    expect(snapshot.equipment.find((item) => item.id === 'spa-mode')).toBeDefined();
  });

  it('skips OneTouch fetching and discovery when the option is disabled', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login)).mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response({ ...home as object, onetouch: 'true' }))
      .mockResolvedValueOnce(response(devices));
    const snapshot = await provider(fetchMock, { exposeOneTouchScenes: false }).getSnapshot();
    expect(snapshot.equipment.some((item) => item.id.startsWith('onetouch-'))).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each(['onetouch-3'] as const)('rejects writes to %s even with cloud control enabled', async (id) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login)).mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response({ ...home as object, onetouch: 'true' }))
      .mockResolvedValueOnce(response(iclDevices)).mockResolvedValueOnce(response(scenes));
    await expect(provider(fetchMock, { enableCloudControl: true }).setPower(id, true)).rejects.toThrow('read-only');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('sends verified ICL power and brightness commands', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login)).mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home)).mockResolvedValueOnce(response(iclDevices))
      .mockImplementation(async () => response({ is_error: 'false' }));
    const cloud = provider(fetchMock, { enableCloudControl: true });
    await cloud.setBrightness('icl-zone-pool', 60);
    const urls = fetchMock.mock.calls.slice(4).map(([url]) => new URL(String(url)).searchParams);
    expect(urls.map((p) => p.get('command'))).toEqual(['onoff_iclzone', 'set_iclzone_color']);
    expect(Object.fromEntries(urls[0])).toMatchObject({ zone_id: 'zone-pool', on_off_action: 'on' });
    expect(Object.fromEntries(urls[1])).toMatchObject({ zone_id: 'zone-pool', dim_level: '60' });
    expect(urls[1].has('color_id')).toBe(false);
  });

  const iclProvider = (zones: object[], reply: object = { is_error: false }) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login)).mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home)).mockResolvedValueOnce(response({ icl_info_list: zones }))
      .mockImplementation(async () => response(reply));
    return {
      cloud: provider(fetchMock, { enableCloudControl: true }),
      writes: () => fetchMock.mock.calls.slice(4).map(([url]) => {
        const { command, zone_id, color_id, dim_level } = Object.fromEntries(new URL(String(url)).searchParams);
        return { command, zone_id, color_id, dim_level };
      }),
    };
  };
  const litZone = { zoneId: '1', zoneName: 'Pool Lights', zoneStatus: 'on', zoneColor: '13', zoneColorVal: 'Fat Tuesday', dim_level: '45' };

  it('reports the color of an ICL zone only while the controller gives one', async () => {
    const { cloud } = iclProvider([litZone, { ...litZone, zoneId: '2', zoneStatus: 'off', zoneColor: '0', zoneColorVal: 'off' }]);
    const { equipment } = await cloud.getSnapshot();
    expect(equipment.find((item) => item.id === 'icl-1')).toMatchObject({ lightProgram: 'Fat Tuesday' });
    expect(equipment.find((item) => item.id === 'icl-2')).not.toHaveProperty('lightProgram');
  });

  it('sends an ICL color with the current brightness, or the one the caller wants', async () => {
    const first = iclProvider([litZone]);
    await first.cloud.setLightProgram('icl-1', 'Ruby Red');
    expect(first.writes()).toEqual([{ command: 'set_iclzone_color', zone_id: '1', color_id: '15', dim_level: '45' }]);
    const second = iclProvider([litZone]);
    await second.cloud.setLightProgram('icl-1', 'Magenta', 80);
    expect(second.writes()).toEqual([{ command: 'set_iclzone_color', zone_id: '1', color_id: '8', dim_level: '80' }]);
  });

  it('turns an ICL zone on before coloring it', async () => {
    const { cloud, writes } = iclProvider([{ ...litZone, zoneStatus: 'off', zoneColor: '0' }]);
    await cloud.setLightProgram('icl-1', 'Sky Blue');
    expect(writes().map((write) => write.command)).toEqual(['onoff_iclzone', 'set_iclzone_color']);
  });

  it('rejects unknown ICL programs without sending anything', async () => {
    const { cloud, writes } = iclProvider([litZone]);
    await expect(cloud.setLightProgram('icl-1', 'Custom Color')).rejects.toThrow('not supported');
    expect(writes()).toEqual([]);
  });

  it.each([true, 'true'])('fails an ICL command answered with is_error %s', async (isError) => {
    await expect(iclProvider([litZone], { is_error: isError }).cloud.setLightProgram('icl-1', 'Violet'))
      .rejects.toThrow('error for set_iclzone_color');
    await expect(iclProvider([litZone], { is_error: isError }).cloud.setPower('icl-1', false))
      .rejects.toThrow('error for onoff_iclzone');
  });

  it('reports login failure without response details', async () => {
    const fetchMock = vi.fn(async () => response({ password: 'leaked-secret' }, 401));
    await expect(provider(fetchMock).connect()).rejects.toBeInstanceOf(CloudAuthenticationError);
    await expect(provider(fetchMock).connect()).rejects.not.toThrow(/leaked-secret|owner@/);
  });

  it('discovers and maps a sanitized RS4 Combo inventory', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(devices));
    const cloud = provider(fetchMock);
    await cloud.connect();
    const snapshot = await cloud.getSnapshot();
    expect(snapshot.systemName).toBe('iAquaLink System');
    expect(snapshot.controllerType).toBe('Jandy RS4 Combo Controller');
    expect(snapshot.equipment.map((item) => item.id)).toEqual(expect.arrayContaining([
      'air-temperature', 'pool-temperature', 'spa-temperature', 'pool-heater', 'spa-heater',
      'heat-pump', 'filter-pump', 'spa-mode', 'air-blower', 'sheer-descent', 'high-speed',
      'pool-light', 'spa-light', 'swg',
    ]));
    expect(snapshot.equipment.find((item) => item.id === 'air-temperature')?.currentTemperatureC).toBe(33.9);
    expect(snapshot.equipment.find((item) => item.id === 'pool-temperature')?.currentTemperatureC).toBe(29.4);
    expect(snapshot.equipment.find((item) => item.id === 'spa-heater')?.targetTemperatureC).toBe(38.9);
    expect(snapshot.equipment.find((item) => item.id === 'heat-pump')).toMatchObject({
      name: 'Heat Pump / Chiller',
      mode: 'cool',
    });
    expect(snapshot.equipment.find((item) => item.id === 'pool-heater')).toMatchObject({
      kind: 'thermostat',
      mode: 'off',
    });
    expect(JSON.stringify(snapshot)).not.toContain('FIXTURE-SERIAL');
  });

  it('omits unavailable zero-valued water temperatures and ignores controller type zero', async () => {
    const unavailableHome = structuredClone(home) as { home_screen: Array<Record<string, unknown>> };
    unavailableHome.home_screen = unavailableHome.home_screen.map((item) => (
      'spa_temp' in item ? { spa_temp: '0' } : 'system_type' in item ? { system_type: '0' } : item
    ));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(unavailableHome))
      .mockResolvedValueOnce(response(devices));
    const cloud = provider(fetchMock);
    await cloud.connect();
    const snapshot = await cloud.getSnapshot();
    expect(snapshot.controllerType).toBe('Jandy iAquaLink Controller');
    const unavailableSpa = snapshot.equipment.find((item) => item.id === 'spa-temperature');
    expect(unavailableSpa).toMatchObject({ available: false });
    expect(unavailableSpa).not.toHaveProperty('currentTemperatureC');
  });

  it('does not convert blank controller setpoints into negative temperatures', async () => {
    const blankSetpointHome = structuredClone(home) as { home_screen: Array<Record<string, unknown>> };
    blankSetpointHome.home_screen = blankSetpointHome.home_screen.map((item) => (
      'pool_set_point' in item ? { pool_set_point: '' } : item
    ));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(blankSetpointHome))
      .mockResolvedValueOnce(response(devices));
    const cloud = provider(fetchMock);
    await cloud.connect();
    const snapshot = await cloud.getSnapshot();
    const poolHeater = snapshot.equipment.find((item) => item.id === 'pool-heater');
    expect(poolHeater).not.toHaveProperty('targetTemperatureC');
  });

  it('renews an expired session and replays discovery once', async () => {
    const refreshed = {
      ...login as object,
      session_id: 'renewed-session',
      userPoolOAuth: { IdToken: 'renewed-id-token' },
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response({}, 401))
      .mockResolvedValueOnce(response(refreshed))
      .mockResolvedValueOnce(response(systems));
    await provider(fetchMock).connect();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[2][0])).toContain('/refresh');
  });

  it('falls back to compatible system discovery when signed discovery returns HTTP 400', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response({}, 400))
      .mockResolvedValueOnce(response(systems));
    await provider(fetchMock).connect();
    const fallbackUrl = new URL(String(fetchMock.mock.calls[2][0]));
    expect(fallbackUrl.pathname).toBe('/devices.json');
    expect(fallbackUrl.searchParams.get('api_key')).toBeTruthy();
    expect(fallbackUrl.searchParams.get('authentication_token')).toBe('fixture-authentication-token');
    expect(fallbackUrl.searchParams.get('user_id')).toBe('100');
  });

  it('times out with a sanitized error', async () => {
    const fetchMock = vi.fn((_url: URL | string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    await expect(provider(fetchMock, { requestTimeoutMs: 1, maxRetries: 0 }).connect())
      .rejects.toEqual(new CloudRequestError('iAquaLink authentication timed out.'));
  });

  it('retries HTTP 5xx using exponential backoff', async () => {
    const sleep = vi.fn(async () => undefined);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({}, 502))
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems));
    await provider(fetchMock, { sleep, retryBaseDelayMs: 10 }).connect();
    expect(sleep).toHaveBeenNthCalledWith(1, 10);
    expect(sleep).toHaveBeenNthCalledWith(2, 20);
  });

  it('keeps the real provider read-only for the discovery preview', async () => {
    await expect(provider(vi.fn()).setPower('filter-pump', true))
      .rejects.toThrow('Cloud control is disabled');
  });

  it('sends a state-aware pool pump toggle when cloud control is enabled', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(devices))
      .mockResolvedValueOnce(response(home));
    const cloud = provider(fetchMock, { enableCloudControl: true });
    await cloud.connect();
    await cloud.setPower('filter-pump', false);
    expect(String(fetchMock.mock.calls[4][0])).toContain('command=set_pool_pump');
  });

  it('sends verified aux and light command parameters', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(devices))
      .mockResolvedValueOnce(response(devices))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(devices))
      .mockResolvedValueOnce(response(devices));
    const cloud = provider(fetchMock, { enableCloudControl: true });
    await cloud.connect();
    await cloud.setPower('air-blower', true);
    expect(String(fetchMock.mock.calls[4][0])).toContain('command=set_aux_1');
    await cloud.setLightProgram('pool-light', 'Caribbean Blue');
    const lightUrl = new URL(String(fetchMock.mock.calls[7][0]));
    expect(lightUrl.searchParams.get('command')).toBe('set_light');
    expect(Object.fromEntries(lightUrl.searchParams)).toMatchObject({
      aux: '4',
      subtype: '1',
      light: '4',
    });
  });

  const customAuxDevices = {
    devices_screen: [
      { status: 'Online' }, { response: '' }, { group: '1' },
      { aux_1: [{ state: '1' }, { label: 'Jet Pump' }, { type: '0' }, { subtype: '0' }] },
      { aux_2: [{ state: '0' }, { label: 'Sheer Dscnt' }, { type: '0' }, { subtype: '0' }] },
      { aux_3: [{ state: '0' }, { label: 'Pool Light' }, { type: '2' }, { subtype: '5' }] },
      { aux_4: [{ state: '0' }, { label: 'Aux 4' }, { type: '0' }, { subtype: '0' }] },
      { aux_EA: [{ state: '0' }, { label: 'Extra Aux' }, { type: '0' }, { subtype: '0' }] },
      { aux_5: [{ state: '0' }, { label: 'Aux Heater' }, { type: '0' }, { subtype: '0' }] },
    ],
  };

  it('exposes aux devices with unrecognized labels under their iAquaLink names', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(customAuxDevices));
    const cloud = provider(fetchMock);
    await cloud.connect();
    const snapshot = await cloud.getSnapshot();
    expect(snapshot.equipment.find((item) => item.id === 'aux-1')).toMatchObject({
      name: 'Jet Pump',
      kind: 'switch',
      on: true,
      metadata: { command: 'set_aux_1' },
    });
    expect(snapshot.equipment.find((item) => item.id === 'sheer-descent')?.name).toBe('Sheer Descent');
    expect(snapshot.equipment.find((item) => item.id === 'pool-light')?.kind).toBe('light');
    expect(snapshot.equipment.map((item) => item.id)).not.toEqual(expect.arrayContaining(['aux-4']));
    expect(snapshot.equipment.map((item) => item.id)).not.toEqual(expect.arrayContaining(['aux-ea']));
  });

  it('does not mistake a custom label kept under the Aux prefix for an unassigned placeholder', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(customAuxDevices));
    const cloud = provider(fetchMock);
    await cloud.connect();
    const snapshot = await cloud.getSnapshot();
    expect(snapshot.equipment.find((item) => item.id === 'aux-5')).toMatchObject({
      name: 'Aux Heater',
      kind: 'switch',
    });
  });

  it('sends the aux command for a device with an unrecognized label', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(customAuxDevices))
      .mockResolvedValueOnce(response(home));
    const cloud = provider(fetchMock, { enableCloudControl: true });
    await cloud.connect();
    await cloud.setPower('aux-1', false);
    expect(String(fetchMock.mock.calls[4][0])).toContain('command=set_aux_1');
  });

  it('routes heat-pump setpoints through the HPM command in controller units', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(login))
      .mockResolvedValueOnce(response(systems))
      .mockResolvedValueOnce(response(home))
      .mockResolvedValueOnce(response(devices))
      .mockResolvedValueOnce(response({}));
    const cloud = provider(fetchMock, { enableCloudControl: true });
    await cloud.connect();
    await cloud.setTargetTemperature('spa-heater', 40);
    const commandUrl = new URL(String(fetchMock.mock.calls[4][0]));
    expect(commandUrl.searchParams.get('command')).toBe('setpoint_hpm_temp');
    expect(commandUrl.searchParams.get('spaheatsetpointtemp')).toBe('104');
  });
});
