import type { PlatformAccessory, Service } from 'homebridge';
import type { IAquaLinkPlatform } from '../platform.js';
import type { EquipmentState } from '../types.js';
import { commandLogPrefix, runWithCommandOrigin } from '../util/command-origin.js';

const PROGRAM_RESET_MS = 1_500;
const DUPLICATE_WINDOW_MS = 20_000;

export class HapEquipmentAccessory {
  private readonly service: Service;
  private readonly momentaryPrograms = new Set<string>();
  private lastCommand?: { action: string; running: boolean; finishedAt: number };
  private state: EquipmentState;

  constructor(
    private readonly platform: IAquaLinkPlatform,
    private readonly accessory: PlatformAccessory,
    initialState: EquipmentState,
  ) {
    this.state = initialState;
    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Jandy')
      .setCharacteristic(this.platform.Characteristic.Model, initialState.kind)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, initialState.id);

    this.service = this.createService(initialState);
    this.configure(initialState);
  }

  update(state: EquipmentState): void {
    this.state = state;
    const C = this.platform.Characteristic;
    if (state.kind === 'temperature') {
      this.service.updateCharacteristic(C.StatusActive, state.available);
      this.service.updateCharacteristic(C.StatusFault, state.available ? C.StatusFault.NO_FAULT : C.StatusFault.GENERAL_FAULT);
      if (state.currentTemperatureC === undefined) {
        this.service.updateCharacteristic(C.CurrentTemperature, new Error('The controller has no current temperature reading.'));
      } else {
        this.service.updateCharacteristic(C.CurrentTemperature, state.currentTemperatureC);
      }
    }
    if (state.kind === 'switch') {
      if (this.pumpUnknown()) this.service.updateCharacteristic(C.On, this.communicationFailure());
      else this.service.updateCharacteristic(C.On, state.on ?? false);
    }
    if (state.kind === 'light') {
      this.service.updateCharacteristic(C.On, state.on ?? false);
      if (state.brightness !== undefined) this.service.updateCharacteristic(C.Brightness, state.brightness);
    }
    if (state.kind === 'thermostat' || state.kind === 'heat-cool-thermostat') {
      const currentTemperature = state.currentTemperatureC ?? this.platform.currentWaterTemperature(state.id);
      if (currentTemperature === undefined) {
        // HomeKit requires Thermostat.CurrentTemperature to be numeric and
        // logs a handler error if an unavailable value is returned.
        this.service.updateCharacteristic(C.CurrentTemperature, 0);
      } else {
        this.service.updateCharacteristic(C.CurrentTemperature, currentTemperature);
      }
      if (state.targetTemperatureC !== undefined) {
        this.service.updateCharacteristic(
          C.TargetTemperature,
          state.id === 'heat-pump' && state.coolingTargetTemperatureC !== undefined
            ? state.coolingTargetTemperatureC
            : state.targetTemperatureC,
        );
        if (state.kind === 'heat-cool-thermostat' && state.id !== 'heat-pump') {
          this.service.updateCharacteristic(C.CoolingThresholdTemperature, state.targetTemperatureC);
        }
      }
      if (state.kind === 'heat-cool-thermostat' && state.id !== 'heat-pump'
        && state.coolingTargetTemperatureC !== undefined) {
        this.service.updateCharacteristic(C.HeatingThresholdTemperature, state.coolingTargetTemperatureC);
      }
    }
  }

  private createService(state: EquipmentState): Service {
    const S = this.platform.Service;
    if (state.kind === 'temperature') return this.accessory.getService(S.TemperatureSensor) ?? this.accessory.addService(S.TemperatureSensor);
    if (state.kind === 'light') {
      const existing = this.accessory.getService(S.Lightbulb);
      if (existing && this.accessory.context.lightUiVersion !== 2) {
        this.accessory.removeService(existing);
      }
      this.accessory.context.lightUiVersion = 2;
      return this.accessory.getService(S.Lightbulb) ?? this.accessory.addService(S.Lightbulb, 'Light');
    }
    if (state.kind === 'thermostat' || state.kind === 'heat-cool-thermostat') {
      const existing = this.accessory.getService(S.Thermostat);
      if (existing && this.accessory.context.thermostatUiVersion !== 4) {
        this.accessory.removeService(existing);
      }
      this.accessory.context.thermostatUiVersion = 4;
      return this.accessory.getService(S.Thermostat) ?? this.accessory.addService(S.Thermostat);
    }
    return this.accessory.getService(S.Switch) ?? this.accessory.addService(S.Switch);
  }

  private configure(state: EquipmentState): void {
    const C = this.platform.Characteristic;
    if (state.kind === 'temperature') {
      this.service.setCharacteristic(C.StatusActive, state.available);
      this.service.setCharacteristic(C.StatusFault, state.available ? C.StatusFault.NO_FAULT : C.StatusFault.GENERAL_FAULT);
      return;
    }
    if (state.kind === 'switch') {
      if (state.metadata?.oneTouch) {
        this.accessory.displayName = state.name;
        this.accessory.getService(this.platform.Service.AccessoryInformation)!.setCharacteristic(C.Name, state.name);
        this.service.displayName = state.name;
        this.service.setCharacteristic(C.Name, state.name);
      }
      if (state.metadata?.readOnly) {
        this.configureReadOnlyCharacteristic(C.On, () => {
          if (this.pumpUnknown()) throw this.communicationFailure();
          return this.state.on ?? false;
        });
        return;
      }
      this.service.getCharacteristic(C.On)
        .onGet(() => this.state.on ?? false)
        .onSet((value) => this.runHapCommand(state.id, `power ${value ? 'on' : 'off'}`,
          () => this.platform.setPower(state.id, Boolean(value))));
      return;
    }
    if (state.kind === 'light') {
      const name = state.metadata?.icl ? state.name : 'Light';
      this.service.displayName = name;
      this.service.setPrimaryService(true);
      this.service.setCharacteristic(C.Name, name);
      this.service.addOptionalCharacteristic(C.ConfiguredName);
      this.service.setCharacteristic(C.ConfiguredName, name);
      // ICL zone control is Matter-only; HAP exposes the zone read-only.
      if (state.metadata?.readOnly || state.metadata?.icl) {
        this.configureReadOnlyCharacteristic(C.On, () => this.state.on ?? false);
        if (state.metadata?.icl || state.brightness !== undefined) {
          this.configureReadOnlyCharacteristic(C.Brightness, () => {
            if (this.state.brightness === undefined) throw new Error('The controller has no brightness reading.');
            return this.state.brightness;
          });
        }
        return;
      }
      this.service.getCharacteristic(C.On).onGet(() => this.state.on ?? false).onSet((value) => this.runHapCommand(
        state.id, `power ${value ? 'on' : 'off'}`, () => this.platform.setPower(state.id, Boolean(value)),
      ));
      this.service.removeCharacteristic(this.service.getCharacteristic(C.Hue));
      this.service.removeCharacteristic(this.service.getCharacteristic(C.Saturation));
      this.service.removeCharacteristic(this.service.getCharacteristic(C.Brightness));
      if (this.platform.config.exposeLightShows !== false) this.configureLightPrograms(state);
      return;
    }
    this.configureThermostat(state);
  }

  // Reporting a pump that could not be read as off would be misleading.
  private pumpUnknown(): boolean {
    return this.state.metadata?.variableSpeedPump === true && !this.state.available;
  }

  private communicationFailure(): Error {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private configureReadOnlyCharacteristic(
    type: Parameters<Service['getCharacteristic']>[0],
    get: () => boolean | number,
  ): void {
    const characteristic = this.service.getCharacteristic(type)!;
    characteristic.setProps({ perms: characteristic.props.perms.filter((permission) => permission !== 'pw') })
      .onGet(get)
      .onSet(() => {
        throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC);
      });
  }

  private configureThermostat(state: EquipmentState): void {
    const C = this.platform.Characteristic;
    // Anchor heating steps at a whole degree: HAP's floating-point step
    // calculation with a 1.1 minimum floors the 40°C maximum to 39.9°C.
    // 1°C also rounds to the controller's minimum of 34°F (or 1°C).
    const minimumHeatingTargetC = 1;
    const minimumTargetC = state.id === 'heat-pump' ? 3.9 : minimumHeatingTargetC;
    if (state.currentTemperatureC !== undefined) {
      this.service.setCharacteristic(C.CurrentTemperature, state.currentTemperatureC);
    } else {
      this.service.updateCharacteristic(C.CurrentTemperature, 0);
    }
    this.service.getCharacteristic(C.CurrentTemperature)
      .onGet(() => {
        const currentTemperature = this.state.currentTemperatureC
          ?? this.platform.currentWaterTemperature(state.id);
        return currentTemperature ?? 0;
      });
    this.service.getCharacteristic(C.TargetTemperature)
      .setProps({ minValue: minimumTargetC, maxValue: 40, minStep: 0.1 })
      .onGet(() => state.id === 'heat-pump'
        ? this.state.coolingTargetTemperatureC ?? 24
        : this.state.targetTemperatureC ?? 24)
      .onSet((value) => state.id === 'heat-pump'
        ? this.runHapCommand(state.id, `cooling setpoint ${Number(value)}°C`,
          () => this.platform.setCoolingTargetTemperature(state.id, Number(value)))
        : this.runHapCommand(state.id, `heating setpoint ${Number(value)}°C`,
          () => this.platform.setTargetTemperature(state.id, Number(value))));
    if (state.kind === 'heat-cool-thermostat' && state.id !== 'heat-pump') {
      this.service.getCharacteristic(C.HeatingThresholdTemperature)
        .setProps({ minValue: 3.9, maxValue: 40, minStep: 0.1 })
        .onGet(() => this.state.coolingTargetTemperatureC ?? 24)
        .onSet((value) => this.runHapCommand(state.id, `cooling setpoint ${Number(value)}°C`,
          () => this.platform.setCoolingTargetTemperature(state.id, Number(value))));
      this.service.getCharacteristic(C.CoolingThresholdTemperature)
        .setProps({ minValue: minimumHeatingTargetC, maxValue: 40, minStep: 0.1 })
        .onGet(() => this.state.targetTemperatureC ?? 30)
        .onSet((value) => this.runHapCommand(state.id, `heating setpoint ${Number(value)}°C`,
          () => this.platform.setTargetTemperature(state.id, Number(value))));
    }
    this.service.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() => {
      if (this.state.currentAction === 'heating') return C.CurrentHeatingCoolingState.HEAT;
      if (this.state.currentAction === 'cooling') return C.CurrentHeatingCoolingState.COOL;
      return C.CurrentHeatingCoolingState.OFF;
    });
    const allowedModes = state.kind === 'heat-cool-thermostat'
      ? [C.TargetHeatingCoolingState.OFF, C.TargetHeatingCoolingState.COOL]
      : [C.TargetHeatingCoolingState.OFF, C.TargetHeatingCoolingState.HEAT];
    this.service.getCharacteristic(C.TargetHeatingCoolingState)
      .setProps({ validValues: allowedModes })
      .onGet(() => this.targetMode()).onSet((value) => {
      const mode = Number(value) === C.TargetHeatingCoolingState.HEAT ? 'heat' : Number(value) === C.TargetHeatingCoolingState.COOL ? 'cool' : Number(value) === C.TargetHeatingCoolingState.AUTO ? 'auto' : 'off';
      return this.runHapCommand(state.id, `mode ${mode}`, () => this.platform.setThermostatMode(state.id, mode));
    });
  }

  private targetMode(): number {
    const C = this.platform.Characteristic;
    if (this.state.mode === 'heat') return C.TargetHeatingCoolingState.HEAT;
    if (this.state.mode === 'cool') return C.TargetHeatingCoolingState.COOL;
    if (this.state.mode === 'auto') return C.TargetHeatingCoolingState.AUTO;
    return C.TargetHeatingCoolingState.OFF;
  }

  // Program switches are momentary: they only pick a program and drop back
  // off, since iAquaLink doesn't report the active program and it can be
  // changed outside HomeKit. The write is acknowledged right away and the
  // reset waits until after that - resetting while the write was still
  // pending made HomeKit treat it as unacknowledged and resend it endlessly.
  private configureLightPrograms(state: EquipmentState): void {
    const S = this.platform.Service;
    const C = this.platform.Characteristic;
    for (const program of state.lightPrograms ?? []) {
      const subtype = `program:${program}`;
      const service = this.accessory.getServiceById(S.Switch, subtype)
        ?? this.accessory.addService(S.Switch, program, subtype);
      service.setCharacteristic(C.Name, program);
      service.setCharacteristic(C.ConfiguredName, program);
      service.updateCharacteristic(C.On, false);
      service.getCharacteristic(C.On)
        .onGet(() => this.momentaryPrograms.has(program))
        .onSet((value) => {
          if (!value) return;
          this.momentaryPrograms.add(program);
          void this.runHapCommand(state.id, `program ${program}`, () => this.platform.setLightProgram(state.id, program));
          setTimeout(() => {
            this.momentaryPrograms.delete(program);
            service.updateCharacteristic(C.On, false);
          }, PROGRAM_RESET_MS);
        });
    }
  }

  // HomeKit can resend a write several times while it waits to see the
  // result. Repeating a command that is already running, or that just ran,
  // adds cloud traffic and, for lights, can cycle the color, so drop it.
  private runHapCommand(id: EquipmentState['id'], action: string, command: () => Promise<void>): Promise<void> {
    return runWithCommandOrigin('HAP', this.platform.api.isMatterEnabled(), async () => {
      const last = this.lastCommand;
      if (last?.action === action && (last.running || Date.now() - last.finishedAt < DUPLICATE_WINDOW_MS)) {
        this.platform.log.debug(`${commandLogPrefix()}Ignoring repeated HAP Set command for ${id}: ${action}`);
        return;
      }
      this.platform.log.info(`${commandLogPrefix()}HAP Set command for ${id}: ${action}`);
      const current = { action, running: true, finishedAt: 0 };
      this.lastCommand = current;
      try {
        await command();
      } finally {
        current.running = false;
        current.finishedAt = Date.now();
      }
    });
  }
}
