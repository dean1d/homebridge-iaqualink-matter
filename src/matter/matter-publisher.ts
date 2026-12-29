import { devices } from 'homebridge';
import type { API, Logger, MatterAccessory } from 'homebridge';
import type { EquipmentState } from '../types.js';
import { PLUGIN_NAME, PLATFORM_NAME } from '../settings.js';
import { hueSaturationToXy, iclFixedColor, nearestIclProgram, xyToHueSaturation } from '../util/light-colors.js';
import { commandLogPrefix, runWithCommandOrigin } from '../util/command-origin.js';

interface MatterCommands {
  setPower(id: EquipmentState['id'], on: boolean): Promise<void>;
  setBrightness(id: EquipmentState['id'], percent: number): Promise<void>;
  setTargetTemperature(id: EquipmentState['id'], temperatureC: number): Promise<void>;
  setCoolingTargetTemperature(id: EquipmentState['id'], temperatureC: number): Promise<void>;
  setThermostatMode(id: EquipmentState['id'], mode: 'off' | 'heat' | 'cool' | 'auto'): Promise<void>;
  setIclProgram(id: EquipmentState['id'], program: string): Promise<void>;
}

type OwnedMatterAccessory = MatterAccessory & {
  _associatedPlugin?: string;
  _associatedPlatform?: string;
};

export function associateMatterAccessory(accessory: MatterAccessory): MatterAccessory {
  // Homebridge 2.2.1 does not persist the registration arguments into its
  // Matter cache, so supply the internal ownership fields it serializes.
  const ownedAccessory = accessory as OwnedMatterAccessory;
  ownedAccessory._associatedPlugin = PLUGIN_NAME;
  ownedAccessory._associatedPlatform = PLATFORM_NAME;
  return accessory;
}

export class MatterPublisher {
  private registration?: Promise<void>;
  private readonly states = new Map<EquipmentState['id'], EquipmentState>();

  constructor(
    private readonly api: API,
    private readonly log: Logger,
    private readonly commands: MatterCommands,
  ) {}

  publish(equipment: EquipmentState[]): void {
    if (!this.api.isMatterEnabled() || !this.api.matter) {
      this.log.debug('Matter is not enabled for this bridge.');
      return;
    }
    for (const item of equipment) this.states.set(item.id, item);

    const accessories: MatterAccessory[] = equipment.flatMap((item) => {
      const deviceType = this.deviceType(item);
      if (!deviceType) return [];
      // Always submit the fully-composed device type (with its Heating/Cooling
      // feature requirements). Homebridge's own Matter cache only persists a
      // bare {name, code} device-type stub - it cannot restore the composed
      // shape - and its AccessoryManager already compares composed features to
      // decide whether to reuse or rebuild the endpoint. Feeding it that stub
      // here (instead of letting it compare against the real thing) silently
      // drops the composed features on every restart, breaking thermostat
      // commands, without preventing the endpoint rebuild it was meant to
      // avoid. deviceType() below deliberately composes only the feature this
      // plugin actually implements (no Occupancy: occupiedHeating/CoolingSetpoint
      // are part of the base Heating/Cooling feature attributes, not gated
      // behind Occupancy) so the restored-from-cache shape and the freshly
      // composed shape always match and the endpoint is reused across restarts.
      return [associateMatterAccessory({
        UUID: this.matterUuid(item.id),
        displayName: item.name,
        deviceType,
        manufacturer: 'Jandy',
        model: item.kind,
        serialNumber: item.id,
        context: { equipmentId: item.id },
        clusters: this.clusters(item),
        handlers: this.handlers(item),
      })];
    });

    if (accessories.length === 0) {
      this.log.info('Registered 0 Matter accessories.');
      this.registration = Promise.resolve();
      return;
    }
    // Homebridge's bridged Matter registration and unregistration methods emit
    // asynchronous events even though they return promises. Do not run legacy
    // cleanup during startup: its event can overlap this registration event and
    // expose or mutate a partial topology. Submit exactly one complete topology.
    this.registration = this.api.matter.registerPlatformAccessories(
      PLUGIN_NAME,
      PLATFORM_NAME,
      accessories,
    ).then(() => {
      this.log.info(`Submitted ${accessories.length} Matter accessories in one topology.`);
    }).catch((error) => {
      this.log.warn(`Matter accessory registration failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  async update(equipment: EquipmentState[]): Promise<void> {
    if (!this.api.matter || !this.registration) return;
    await this.registration;
    for (const item of equipment) {
      this.states.set(item.id, item);
      const uuid = this.matterUuid(item.id);
      try {
        await this.api.matter.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', {
          reachable: item.available,
          ...(item.metadata?.oneTouch ? { nodeLabel: item.name } : {}),
        });
        if (item.kind === 'temperature') {
          await this.api.matter.updateAccessoryState(uuid, 'temperatureMeasurement', {
            measuredValue: item.available && item.currentTemperatureC !== undefined
              ? Math.round(item.currentTemperatureC * 100)
              : null,
          });
        } else if (item.kind === 'switch' || item.kind === 'light') {
          await this.api.matter.updateAccessoryState(uuid, 'onOff', { onOff: item.on ?? false });
          if (item.kind === 'light' && item.brightness !== undefined) {
            await this.api.matter.updateAccessoryState(uuid, 'levelControl', {
              currentLevel: Math.round(item.brightness * 254 / 100),
            });
          }
          const color = this.colorState(item);
          if (color) await this.api.matter.updateAccessoryState(uuid, 'colorControl', color);
        } else {
          await this.api.matter.updateAccessoryState(uuid, 'thermostat', this.thermostatState(item));
        }
      } catch (error) {
        this.log.debug(`Matter state update skipped for ${item.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private deviceType(item: EquipmentState) {
    const types = this.api.matter!.deviceTypes;
    if (item.kind === 'temperature') return types.TemperatureSensor;
    if (this.hasColor(item)) return types.ExtendedColorLight;
    if (item.kind === 'light') return item.metadata?.icl || item.brightness !== undefined ? types.DimmableLight : types.OnOffLight;
    if (item.kind === 'thermostat') {
      return devices.ThermostatDevice.with(
        devices.ThermostatRequirements.ThermostatServer.with('Heating'),
      );
    }
    if (item.kind === 'heat-cool-thermostat') {
      return devices.ThermostatDevice.with(
        devices.ThermostatRequirements.ThermostatServer.with('Cooling'),
      );
    }
    if (item.kind === 'switch') return types.OnOffOutlet;
    return undefined;
  }

  private hasColor(item: EquipmentState): boolean {
    return item.metadata?.icl === true && !item.metadata.readOnly;
  }

  // Shows, the stored custom color and a zone that is off have no color to
  // report; leave whatever the controller of this accessory last displayed.
  private colorState(item: EquipmentState) {
    const color = this.hasColor(item) ? iclFixedColor(item.lightProgram) : undefined;
    return color && this.matterColor(color.hue, color.saturation);
  }

  private matterColor(hue: number, saturation: number) {
    const { x, y } = hueSaturationToXy(hue, saturation);
    return {
      // Matter enum: CurrentHueAndCurrentSaturation=0.
      colorMode: 0, enhancedColorMode: 0,
      currentHue: Math.round(hue * 254 / 360), currentSaturation: Math.round(saturation * 254 / 100),
      currentX: Math.round(x * 65_536), currentY: Math.round(y * 65_536),
    };
  }

  private clusters(item: EquipmentState): NonNullable<MatterAccessory['clusters']> {
    if (item.kind === 'temperature') return {
      temperatureMeasurement: {
        measuredValue: item.available && item.currentTemperatureC !== undefined
          ? Math.round(item.currentTemperatureC * 100)
          : null,
      },
    };
    if (item.kind === 'light') return {
      onOff: { onOff: item.on ?? false },
      ...(!item.metadata?.icl && item.brightness === undefined ? {} : {
        levelControl: {
          minLevel: 1, maxLevel: 254,
          ...(item.brightness === undefined ? {} : { currentLevel: Math.round(item.brightness * 254 / 100) }),
        },
      }),
      ...(this.hasColor(item) ? {
        colorControl: {
          // Homebridge restores the cluster's features from these attributes
          // after a restart, so always declare hue/saturation, xy and mireds.
          ...(this.colorState(item) ?? this.matterColor(0, 0)),
          // Extended Color Light requires color temperature; any white maps to Alpine White.
          colorTemperatureMireds: 200, colorTempPhysicalMinMireds: 153, colorTempPhysicalMaxMireds: 500,
          coupleColorTempToLevelMinMireds: 153,
        },
      } : {}),
    };
    if (item.kind === 'switch') return { onOff: { onOff: item.on ?? false } };
    return { thermostat: this.thermostatState(item) };
  }

  private thermostatState(item: EquipmentState) {
    const heatCool = item.kind === 'heat-cool-thermostat';
    const minimumHeatSetpoint = 111;
    const minimumCoolSetpoint = 389;
    const maximumSetpoint = 4000;
    const systemMode = item.mode === 'heat' ? 4 : item.mode === 'cool' ? 3 : 0;
    const temperatureId = item.id === 'spa-heater' ? 'spa-temperature' : 'pool-temperature';
    const localTemperatureC = item.currentTemperatureC
      ?? this.states.get(temperatureId)?.currentTemperatureC;
    if (heatCool) {
      return {
        localTemperature: localTemperatureC === undefined ? null : Math.round(localTemperatureC * 100),
        // Matter enum: CoolingOnly=0.
        controlSequenceOfOperation: 0,
        systemMode,
        absMinCoolSetpointLimit: minimumCoolSetpoint,
        absMaxCoolSetpointLimit: maximumSetpoint,
        minCoolSetpointLimit: minimumCoolSetpoint,
        maxCoolSetpointLimit: maximumSetpoint,
        ...(item.coolingTargetTemperatureC === undefined ? {} : {
          occupiedCoolingSetpoint: Math.round(item.coolingTargetTemperatureC * 100),
        }),
      };
    }
    // iAquaLink calls the lower threshold "chill" and the upper threshold
    // "heat"; Matter names those same boundaries heating and cooling.
    let heatingSetpoint = item.targetTemperatureC === undefined
      ? undefined
      : Math.round(item.targetTemperatureC * 100);
    let coolingSetpoint = item.targetTemperatureC === undefined
      ? undefined
      : Math.round(item.targetTemperatureC * 100);
    if (heatCool && heatingSetpoint !== undefined) {
      coolingSetpoint ??= heatingSetpoint + 278;
      if (coolingSetpoint - heatingSetpoint < 278) {
        coolingSetpoint = Math.min(maximumSetpoint, heatingSetpoint + 278);
        if (coolingSetpoint - heatingSetpoint < 278) {
          heatingSetpoint = coolingSetpoint - 278;
        }
      }
    }
    return {
      localTemperature: localTemperatureC === undefined ? null : Math.round(localTemperatureC * 100),
      // Matter enum: CoolingOnly=0, HeatingOnly=2.
      controlSequenceOfOperation: heatCool ? 0 : 2,
      systemMode,
      absMinHeatSetpointLimit: minimumHeatSetpoint,
      absMaxHeatSetpointLimit: maximumSetpoint,
      minHeatSetpointLimit: minimumHeatSetpoint,
      maxHeatSetpointLimit: maximumSetpoint,
      ...(heatCool ? {
        absMinCoolSetpointLimit: minimumCoolSetpoint,
        absMaxCoolSetpointLimit: maximumSetpoint,
        minCoolSetpointLimit: minimumCoolSetpoint,
        maxCoolSetpointLimit: maximumSetpoint,
        // Matter only supports tenths of a degree Celsius here. Five degrees
        // Fahrenheit is 2.777...°C, so advertise 2.7°C; command writes still
        // enforce the controller's full 5°F separation.
        minSetpointDeadBand: 27,
      } : {}),
      ...(heatingSetpoint === undefined ? {} : {
        occupiedHeatingSetpoint: heatingSetpoint,
        ...(heatCool ? {
          occupiedCoolingSetpoint: coolingSetpoint,
        } : {}),
      }),
    };
  }

  private handlers(item: EquipmentState): MatterAccessory['handlers'] {
    if (item.metadata?.readOnly) {
      const reject = async () => {
        throw new this.api.matter!.status.InvalidInState('This accessory is read-only; cloud commands have not been verified.');
      };
      return {
        onOff: { on: reject, off: reject, toggle: reject },
        ...(!item.metadata?.icl && item.brightness === undefined ? {} : {
          levelControl: { moveToLevel: reject, moveToLevelWithOnOff: reject, move: reject, step: reject, stop: reject },
        }),
      };
    }
    if (item.kind === 'switch' || item.kind === 'light') {
      const level = (args?: { level?: number }) => this.runMatterCommand(
        item.id, `brightness level ${args?.level}`,
        // Matter levels are 0-254; the minimum level (1) turns the zone off.
        () => this.commands.setBrightness(item.id, (args?.level ?? 0) <= 1 ? 0 : (args!.level! * 100) / 254),
      );
      return {
        ...(item.metadata?.icl ? { levelControl: { moveToLevel: level, moveToLevelWithOnOff: level } } : {}),
        ...(this.hasColor(item) ? { colorControl: this.colorHandlers(item.id) } : {}),
        onOff: {
          on: () => this.runMatterCommand(item.id, 'power on', () => this.commands.setPower(item.id, true)),
          off: () => this.runMatterCommand(item.id, 'power off', () => this.commands.setPower(item.id, false)),
          toggle: () => this.runMatterCommand(item.id, 'power toggle', () => this.commands.setPower(
            item.id,
            !(this.states.get(item.id)?.on ?? false),
          )),
        },
      };
    }
    if (item.kind === 'heat-cool-thermostat') {
      return {
        thermostat: {
          systemModeChange: (args) => {
            const mode = args?.systemMode === 3 ? 'cool' : 'off';
            return this.runMatterCommand(item.id, `mode ${mode}`, () => this.commands.setThermostatMode(item.id, mode));
          },
          occupiedCoolingSetpointChange: (args) => {
            const temperatureC = (args?.occupiedCoolingSetpoint ?? 0) / 100;
            return this.runMatterCommand(item.id, `cooling setpoint ${temperatureC}°C`,
              () => this.commands.setCoolingTargetTemperature(item.id, temperatureC));
          },
        },
      };
    }
    if (item.kind === 'thermostat') {
      return {
        thermostat: {
          systemModeChange: (args) => {
            const mode = args?.systemMode === 4 ? 'heat' : 'off';
            return this.runMatterCommand(item.id, `mode ${mode}`,
              () => this.commands.setThermostatMode(item.id, mode));
          },
          occupiedHeatingSetpointChange: (args) => {
            const temperatureC = (args?.occupiedHeatingSetpoint ?? 0) / 100;
            return this.runMatterCommand(item.id, `heating setpoint ${temperatureC}°C`,
              () => this.commands.setTargetTemperature(item.id, temperatureC));
          },
        },
      };
    }
    return {};
  }

  // A zone shows one of its fixed colors, so every request goes to the nearest.
  private colorHandlers(id: EquipmentState['id']): NonNullable<MatterAccessory['handlers']>['colorControl'] {
    const select = (program: string) => this.runMatterCommand(
      id, `color ${program}`, () => this.commands.setIclProgram(id, program),
    );
    const current = () => iclFixedColor(this.states.get(id)?.lightProgram);
    // matter.js applies a combined hue/saturation command by calling the hue
    // and then the saturation handler. Skip those two follow-ups: they would
    // send the same color twice more.
    let followUps: { hue?: number; saturation?: number; until: number } = { until: 0 };
    const isFollowUp = (key: 'hue' | 'saturation', value: number) => {
      if (Date.now() > followUps.until || followUps[key] !== value) return false;
      delete followUps[key];
      return true;
    };
    return {
      moveToHueAndSaturationLogic: async ({ hue, saturation }) => {
        await select(nearestIclProgram(hue * 360 / 254, saturation * 100 / 254));
        followUps = { hue, saturation, until: Date.now() + 2_000 };
      },
      moveToHueLogic: async ({ targetHue, isEnhancedHue }) => {
        if (!isEnhancedHue && isFollowUp('hue', targetHue)) return;
        await select(nearestIclProgram(targetHue * 360 / (isEnhancedHue ? 65_535 : 254), current()?.saturation ?? 100));
      },
      moveToSaturationLogic: async ({ targetSaturation }) => {
        if (isFollowUp('saturation', targetSaturation)) return;
        await select(nearestIclProgram(current()?.hue ?? 0, targetSaturation * 100 / 254));
      },
      moveToColorLogic: ({ targetX, targetY }) => {
        const { hue, saturation } = xyToHueSaturation(targetX / 65_536, targetY / 65_536);
        return select(nearestIclProgram(hue, saturation));
      },
      moveToColorTemperatureLogic: () => select('Alpine White'),
      // Called on every change between hue/saturation, xy and mireds. Without
      // a handler Homebridge throws outside the command and the process exits.
      stopAllColorMovement: async () => undefined,
    };
  }

  private runMatterCommand(id: EquipmentState['id'], action: string, command: () => Promise<void>): Promise<void> {
    return runWithCommandOrigin('Matter', this.api.isMatterEnabled(), () => {
      this.log.info(`${commandLogPrefix()}Matter Set command for ${id}: ${action}`);
      return command();
    });
  }

  private matterUuid(id: EquipmentState['id']): string {
    return this.api.hap.uuid.generate(`iaqualink:matter:v7:${id}`);
  }
}
