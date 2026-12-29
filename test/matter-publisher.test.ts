import type { API, Logger, MatterAccessory } from 'homebridge';
import { describe, expect, it, vi } from 'vitest';
import { associateMatterAccessory, MatterPublisher } from '../src/matter/matter-publisher.js';
import type { EquipmentState } from '../src/types.js';

describe('associateMatterAccessory', () => {
  it('reports dimmable ICL zones and OneTouch scenes while rejecting all monitoring commands', async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    const update = vi.fn().mockResolvedValue(undefined);
    const dimmable = {};
    const api = {
      isMatterEnabled: () => true,
      hap: { uuid: { generate: (value: string) => value } },
      matter: {
        deviceTypes: { DimmableLight: dimmable, OnOffOutlet: {} },
        registerPlatformAccessories: register,
        updateAccessoryState: update,
        status: { InvalidInState: Error },
      },
    } as unknown as API;
    const commands = {
      setPower: vi.fn(), setBrightness: vi.fn(), setTargetTemperature: vi.fn(),
      setCoolingTargetTemperature: vi.fn(), setThermostatMode: vi.fn(), setIclProgram: vi.fn(),
    };
    const publisher = new MatterPublisher(api, { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as Logger, commands);
    const zone: EquipmentState = {
      id: 'icl-zone-pool', name: 'Pool Lights', kind: 'light', available: true,
      on: false, brightness: 45, metadata: { readOnly: true, icl: true },
    };
    const scene: EquipmentState = {
      id: 'onetouch-3', name: 'OneTouch Clean Mode', kind: 'switch', available: true,
      on: false, metadata: { readOnly: true, oneTouch: true },
    };
    publisher.publish([zone, scene]);
    const accessories = register.mock.calls[0][2] as MatterAccessory[];
    expect(accessories[0].deviceType).toBe(dimmable);
    expect(accessories[0].displayName).toBe('Pool Lights');
    expect(accessories[0].clusters).toMatchObject({ onOff: { onOff: false }, levelControl: { currentLevel: 114 } });
    expect(accessories[1].displayName).toBe('OneTouch Clean Mode');
    expect(accessories[1].UUID).toBe('iaqualink:matter:v7:onetouch-3');
    for (const accessory of accessories) {
      for (const cluster of Object.values(accessory.handlers!)) {
        for (const handler of Object.values(cluster!)) {
          await expect((handler as () => Promise<void>)()).rejects.toThrow('read-only');
        }
      }
    }
    expect(commands.setPower).not.toHaveBeenCalled();
    await publisher.update([{ ...zone, on: true, brightness: 40 }, scene]);
    expect(update).toHaveBeenCalledWith('iaqualink:matter:v7:onetouch-3', 'bridgedDeviceBasicInformation', {
      reachable: true, nodeLabel: 'OneTouch Clean Mode',
    });
    expect(update).toHaveBeenCalledWith(expect.any(String), 'onOff', { onOff: true });
    expect(update).toHaveBeenCalledWith(expect.any(String), 'levelControl', { currentLevel: 102 });
  });

  it('routes writable ICL level commands to setBrightness', async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    const api = {
      isMatterEnabled: () => true,
      hap: { uuid: { generate: (value: string) => value } },
      matter: { deviceTypes: { ExtendedColorLight: {} }, registerPlatformAccessories: register, status: { InvalidInState: Error } },
    } as unknown as API;
    const commands = {
      setPower: vi.fn().mockResolvedValue(undefined), setBrightness: vi.fn().mockResolvedValue(undefined),
      setTargetTemperature: vi.fn(), setCoolingTargetTemperature: vi.fn(), setThermostatMode: vi.fn(), setIclProgram: vi.fn(),
    };
    new MatterPublisher(api, { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as Logger, commands).publish([{
      id: 'icl-zone-pool', name: 'Pool Lights', kind: 'light', available: true, on: true, brightness: 45,
      metadata: { icl: true, zoneId: 'zone-pool' },
    }]);
    const handlers = (register.mock.calls[0][2] as MatterAccessory[])[0].handlers as any;
    await handlers.levelControl.moveToLevelWithOnOff({ level: 127 });
    await handlers.levelControl.moveToLevel({ level: 1 });
    expect(commands.setBrightness).toHaveBeenNthCalledWith(1, 'icl-zone-pool', 50);
    expect(commands.setBrightness).toHaveBeenNthCalledWith(2, 'icl-zone-pool', 0);
  });

  it('publishes a writable ICL zone as a color light and sends the nearest fixed color', async () => {
    const register = vi.fn().mockResolvedValue(undefined);
    const update = vi.fn().mockResolvedValue(undefined);
    const extendedColorLight = {};
    const api = {
      isMatterEnabled: () => true,
      hap: { uuid: { generate: (value: string) => value } },
      matter: {
        deviceTypes: { ExtendedColorLight: extendedColorLight },
        registerPlatformAccessories: register, updateAccessoryState: update,
      },
    } as unknown as API;
    const setIclProgram = vi.fn().mockResolvedValue(undefined);
    const commands = {
      setPower: vi.fn(), setBrightness: vi.fn(), setTargetTemperature: vi.fn(),
      setCoolingTargetTemperature: vi.fn(), setThermostatMode: vi.fn(), setIclProgram,
    };
    const zone: EquipmentState = {
      id: 'icl-1', name: 'Pool Lights', kind: 'light', available: true, on: true, brightness: 45,
      lightProgram: 'Magenta', metadata: { icl: true, zoneId: '1' },
    };
    const publisher = new MatterPublisher(api, { info: vi.fn(), warn: vi.fn(), debug: vi.fn() } as unknown as Logger, commands);
    publisher.publish([zone]);
    const accessory = (register.mock.calls[0][2] as MatterAccessory[])[0];
    expect(accessory.deviceType).toBe(extendedColorLight);
    expect(accessory.clusters?.colorControl).toMatchObject({
      currentHue: 213, currentSaturation: 229, currentX: expect.any(Number), currentY: expect.any(Number),
      colorTemperatureMireds: expect.any(Number), coupleColorTempToLevelMinMireds: expect.any(Number),
    });
    const color = (accessory.handlers as any).colorControl;
    await color.moveToHueAndSaturationLogic({ hue: 155, saturation: 224 });
    // matter.js follows a combined command with these two.
    await color.moveToHueLogic({ targetHue: 155, isEnhancedHue: false });
    await color.moveToSaturationLogic({ targetSaturation: 224 });
    await color.moveToHueLogic({ targetHue: 250, isEnhancedHue: false });
    await color.moveToHueLogic({ targetHue: 40_000, isEnhancedHue: true });
    await color.moveToSaturationLogic({ targetSaturation: 0 });
    await color.moveToColorLogic({ targetX: 0.15 * 65_536, targetY: 0.06 * 65_536 });
    await color.moveToColorTemperatureLogic({ colorTemperatureMireds: 300 });
    expect(setIclProgram.mock.calls).toEqual([
      ['icl-1', 'Cobalt Blue'], ['icl-1', 'Ruby Red'], ['icl-1', 'Cobalt Blue'],
      ['icl-1', 'Alpine White'], ['icl-1', 'Cobalt Blue'], ['icl-1', 'Alpine White'],
    ]);
    await expect(color.stopAllColorMovement()).resolves.toBeUndefined();
    const colorUpdates = () => update.mock.calls.filter(([, cluster]) => cluster === 'colorControl');
    await publisher.update([{ ...zone, lightProgram: 'Ruby Red' }]);
    expect(colorUpdates()).toEqual([['iaqualink:matter:v7:icl-1', 'colorControl', {
      colorMode: 0, enhancedColorMode: 0, currentHue: 250, currentSaturation: 229,
      currentX: expect.any(Number), currentY: expect.any(Number),
    }]]);
    // A show has no single color to report.
    await publisher.update([{ ...zone, lightProgram: 'Fat Tuesday' }]);
    expect(colorUpdates()).toHaveLength(1);
  });

  it('sets the ownership fields serialized by Homebridge 2.2.1', () => {
    const accessory = {} as MatterAccessory & {
      _associatedPlugin?: string;
      _associatedPlatform?: string;
    };

    expect(associateMatterAccessory(accessory)).toBe(accessory);
    expect(accessory._associatedPlugin).toBe('homebridge-iaqualink-matter');
    expect(accessory._associatedPlatform).toBe('iAquaLink');
  });

  it('submits one complete topology in discovery order and routes commands correctly', async () => {
    const onOffOutlet = {};
    const registerPlatformAccessories = vi.fn().mockResolvedValue(undefined);
    const unregisterPlatformAccessories = vi.fn().mockResolvedValue(undefined);
    const api = {
      isMatterEnabled: () => true,
      hap: { uuid: { generate: (value: string) => value } },
      matter: {
        deviceTypes: {
          TemperatureSensor: {},
          Thermostat: {},
          OnOffOutlet: onOffOutlet,
          OnOffLight: {},
        },
        registerPlatformAccessories,
        unregisterPlatformAccessories,
      },
    } as unknown as API;
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    } as unknown as Logger;
    const commands = {
      setPower: vi.fn().mockResolvedValue(undefined),
      setBrightness: vi.fn().mockResolvedValue(undefined),
      setTargetTemperature: vi.fn().mockResolvedValue(undefined),
      setCoolingTargetTemperature: vi.fn().mockResolvedValue(undefined),
      setThermostatMode: vi.fn().mockResolvedValue(undefined),
      setIclProgram: vi.fn().mockResolvedValue(undefined),
    };
    const equipment: EquipmentState[] = [
      { id: 'spa-mode', name: 'Spa Mode', kind: 'switch', available: true },
      { id: 'spa-light', name: 'Spa Light', kind: 'light', available: true },
      { id: 'pool-heater', name: 'Pool Heater', kind: 'thermostat', available: true },
      { id: 'filter-pump', name: 'Filter Pump', kind: 'switch', available: true },
      { id: 'pool-temperature', name: 'Pool Temperature', kind: 'temperature', available: true },
    ];

    new MatterPublisher(api, log, commands).publish(equipment);

    await vi.waitFor(() => expect(registerPlatformAccessories).toHaveBeenCalledTimes(1));
    const [plugin, platform, accessories] = registerPlatformAccessories.mock.calls[0]!;
    expect(plugin).toBe('homebridge-iaqualink-matter');
    expect(platform).toBe('iAquaLink');
    expect(unregisterPlatformAccessories).not.toHaveBeenCalled();
    expect(accessories).toHaveLength(5);
    expect(accessories.map((accessory: MatterAccessory) => accessory.context.equipmentId))
      .toEqual(['spa-mode', 'spa-light', 'pool-heater', 'filter-pump', 'pool-temperature']);
    expect(accessories.map((accessory: MatterAccessory) => accessory.UUID)).toEqual([
      'iaqualink:matter:v7:spa-mode',
      'iaqualink:matter:v7:spa-light',
      'iaqualink:matter:v7:pool-heater',
      'iaqualink:matter:v7:filter-pump',
      'iaqualink:matter:v7:pool-temperature',
    ]);

    const filterPump = accessories[3] as MatterAccessory & {
      _associatedPlugin?: string;
      _associatedPlatform?: string;
    };
    expect(filterPump.deviceType).toBe(onOffOutlet);
    expect(filterPump._associatedPlugin).toBe('homebridge-iaqualink-matter');
    expect(filterPump._associatedPlatform).toBe('iAquaLink');
    expect(accessories.every((accessory: MatterAccessory & {
      _associatedPlugin?: string;
      _associatedPlatform?: string;
    }) => accessory._associatedPlugin === 'homebridge-iaqualink-matter'
      && accessory._associatedPlatform === 'iAquaLink')).toBe(true);
    const handlers = Object.fromEntries(accessories.map((accessory: MatterAccessory) => [
      accessory.context.equipmentId,
      accessory.handlers,
    ])) as Record<string, any>;
    await handlers['filter-pump'].onOff.off();
    await handlers['spa-mode'].onOff.on();
    await handlers['spa-light'].onOff.on();
    await handlers['pool-heater'].thermostat.systemModeChange({ systemMode: 4 });
    expect(commands.setPower).toHaveBeenNthCalledWith(1, 'filter-pump', false);
    expect(commands.setPower).toHaveBeenNthCalledWith(2, 'spa-mode', true);
    expect(commands.setPower).toHaveBeenNthCalledWith(3, 'spa-light', true);
    expect(commands.setThermostatMode).toHaveBeenCalledWith('pool-heater', 'heat');
    expect(log.info).toHaveBeenCalledWith('Matter - Matter Set command for spa-mode: power on');
    expect(log.info).toHaveBeenCalledWith('Submitted 5 Matter accessories in one topology.');
  });
});
