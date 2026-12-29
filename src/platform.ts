import type { API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, Service } from 'homebridge';
import { CloudIAquaLinkProvider } from './api/cloud-provider.js';
import { MockIAquaLinkProvider } from './api/mock-provider.js';
import type { IAquaLinkProvider } from './api/provider.js';
import { HapEquipmentAccessory } from './accessories/hap-accessory.js';
import { MatterPublisher } from './matter/matter-publisher.js';
import { redact } from './diagnostics/redact.js';
import { PLUGIN_NAME, PLATFORM_NAME } from './settings.js';
import type { EquipmentId, EquipmentState, IAquaLinkConfig, SystemSnapshot } from './types.js';
import { CommandQueue } from './util/command-queue.js';

export class IAquaLinkPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  private readonly cachedAccessories: PlatformAccessory[] = [];
  private readonly handlers = new Map<EquipmentId, HapEquipmentAccessory>();
  private readonly queue = new CommandQueue();
  private readonly pendingStates = new Map<EquipmentId, {
    values: Partial<EquipmentState>;
    expiresAt: number;
  }>();
  private readonly requestedPrograms = new Map<EquipmentId, string>();
  private readonly provider: IAquaLinkProvider;
  private readonly matterPublisher: MatterPublisher;
  private snapshot?: SystemSnapshot;
  private timer?: NodeJS.Timeout;
  private discovered = false;
  private refreshFailing = false;

  constructor(readonly log: Logger, readonly config: IAquaLinkConfig, readonly api: API) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.provider = config.useMockApi
      ? new MockIAquaLinkProvider()
      : new CloudIAquaLinkProvider(log, config.username, config.password, {
          enableCloudControl: config.enableCloudControl !== false,
          exposeOneTouchScenes: config.exposeOneTouchScenes !== false,
        });
    this.matterPublisher = new MatterPublisher(api, log, {
      setPower: (id, on) => this.setPower(id, on),
      setBrightness: (id, percent) => this.setBrightness(id, percent),
      setTargetTemperature: (id, temperatureC) => this.setTargetTemperature(id, temperatureC),
      setCoolingTargetTemperature: (id, temperatureC) => this.setCoolingTargetTemperature(id, temperatureC),
      setThermostatMode: (id, mode) => this.setThermostatMode(id, mode),
      setIclProgram: (id, program) => this.setIclProgram(id, program),
    });
    api.on('didFinishLaunching', () => void this.launch());
    api.on('shutdown', () => void this.shutdown());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cachedAccessories.push(accessory);
  }

  async setPower(id: EquipmentId, on: boolean): Promise<void> {
    const preferredProgram = id === 'pool-light'
      ? this.config.poolLightProgram
      : id === 'spa-light'
        ? this.config.spaLightProgram
        : undefined;
    if (on && preferredProgram) {
      await this.runCommand(id, () => this.provider.setLightProgram(id, preferredProgram), () => this.applyOptimisticUpdate(id, { on: true }));
      return;
    }
    await this.runCommand(id, () => this.provider.setPower(id, on), () => this.applyOptimisticUpdate(id, { on }));
  }
  async setBrightness(id: EquipmentId, percent: number): Promise<void> {
    const level = Math.min(100, Math.max(0, Math.round(percent)));
    await this.runCommand(id, () => this.provider.setBrightness(id, level),
      () => this.applyOptimisticUpdate(id, level === 0 ? { on: false } : { on: true, brightness: level }));
  }
  async setTargetTemperature(id: EquipmentId, temperatureC: number): Promise<void> {
    if (id === 'heat-pump') {
      await this.setCoolingTargetTemperature(id, temperatureC);
      return;
    }
    await this.runCommand(id, () => this.provider.setTargetTemperature(id, temperatureC), () => {
      this.applyOptimisticUpdate(id, { targetTemperatureC: temperatureC });
      if (id === 'pool-heater') {
        const chill = this.snapshot?.equipment.find(
          (item) => item.id === 'heat-pump',
        )?.coolingTargetTemperatureC;
        const adjustedChill = temperatureC + 5 / 1.8;
        if (chill !== undefined && Math.abs(temperatureC - chill) < 5 / 1.8 && adjustedChill <= 40) {
          this.applyOptimisticUpdate('heat-pump', { coolingTargetTemperatureC: adjustedChill });
        }
      }
    });
  }
  async setCoolingTargetTemperature(id: EquipmentId, temperatureC: number): Promise<void> {
    await this.runCommand(id, () => this.provider.setCoolingTargetTemperature(id, temperatureC), () => {
      this.applyOptimisticUpdate('heat-pump', { coolingTargetTemperatureC: temperatureC });
      const heat = this.snapshot?.equipment.find(
        (item) => item.id === 'pool-heater',
      )?.targetTemperatureC;
      const adjustedHeat = temperatureC - 5 / 1.8;
      if (heat !== undefined
        && Math.abs(heat - temperatureC) < 5 / 1.8
        && adjustedHeat >= (34 - 32) / 1.8) {
        this.applyOptimisticUpdate('pool-heater', { targetTemperatureC: adjustedHeat });
      }
    });
  }
  async setThermostatMode(id: EquipmentId, mode: 'off' | 'heat' | 'cool' | 'auto'): Promise<void> {
    await this.runCommand(id, () => this.provider.setThermostatMode(id, mode), () => this.applyOptimisticUpdate(id, { mode, on: mode !== 'off' }));
  }
  async setLightProgram(id: EquipmentId, program: string): Promise<void> {
    await this.runCommand(id, () => this.provider.setLightProgram(id, program), () => this.applyOptimisticUpdate(id, { on: true }));
  }

  // Color of an Infinite WaterColors zone. Dragging across a color wheel sends
  // a stream of colors that mostly map to the same few programs, and each write
  // takes seconds, so only the most recent program is sent and repeats of one
  // that is still settling are dropped.
  async setIclProgram(id: EquipmentId, program: string): Promise<void> {
    this.requestedPrograms.set(id, program);
    let sent = false;
    await this.runCommand(id, async () => {
      if (this.requestedPrograms.get(id) !== program) return;
      const pending = this.pendingStates.get(id)?.values;
      if (pending?.lightProgram === program && pending.on !== false) return;
      const brightness = pending?.brightness
        ?? this.snapshot?.equipment.find((item) => item.id === id)?.brightness;
      await this.provider.setLightProgram(id, program, brightness);
      sent = true;
    }, () => {
      if (sent) this.applyOptimisticUpdate(id, { on: true, lightProgram: program });
    });
  }

  currentWaterTemperature(id: EquipmentId): number | undefined {
    const temperatureId = id === 'spa-heater' ? 'spa-temperature' : 'pool-temperature';
    return this.snapshot?.equipment.find((item) => item.id === temperatureId)?.currentTemperatureC;
  }

  private async runCommand(
    id: EquipmentId,
    command: () => Promise<void>,
    onSuccess?: () => void,
  ): Promise<void> {
    try {
      await this.queue.enqueue(command);
      onSuccess?.();
    } catch (error) {
      this.log.warn(`Command for ${id} was not applied: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Route through the same queue as the command itself so a burst of
    // retried commands (e.g. a controller resending a write) can never have
    // their refreshes overlap. A concurrent getSnapshot() for one device
    // racing another's was republishing stale/inconsistent state for
    // unrelated equipment to Matter, making a controller "correct" a device
    // nobody touched. Deliberately not awaited: the caller (a HAP/Matter
    // write handler) only needs to wait for the command itself to
    // acknowledge - making it also wait for this refresh added a second full
    // cloud round-trip on top of the command's own, which was slow enough
    // that HomeKit treated the write as unacknowledged and resent it.
    void this.queue.enqueue(() => this.refresh());
  }

  // Start polling even if the first refresh fails: if the cloud or the
  // controller is offline at startup, a later poll connects and runs
  // discovery once it is reachable again, instead of the plugin staying
  // dead until Homebridge is restarted.
  private async launch(): Promise<void> {
    await this.queue.enqueue(() => this.refresh());
    const interval = Math.max(15, this.config.pollIntervalSeconds ?? 30) * 1000;
    this.timer = setInterval(() => void this.queue.enqueue(() => this.refresh()), interval);
  }

  private async refresh(): Promise<void> {
    const initial = !this.discovered;
    try {
      const receivedSnapshot = await this.provider.getSnapshot();
      // While one of our own commands is still settling, any difference in
      // this poll is (or may be a side effect of) that command, not an
      // outside change, so it is not reported as one. Expired entries are
      // dropped first: a command that never showed up in the cloud state
      // (e.g. it was undone from the app before the cloud caught up), or
      // one remembered for equipment this system doesn't have, would
      // otherwise keep suppressing the report - the latter forever.
      const now = Date.now();
      for (const [id, pending] of this.pendingStates) {
        if (pending.expiresAt <= now) this.pendingStates.delete(id);
      }
      const settling = this.pendingStates.size > 0;
      const previous = this.snapshot;
      const poolTemperature = receivedSnapshot.equipment.find(
        (item) => item.id === 'pool-temperature',
      )?.currentTemperatureC;
      const spaTemperature = receivedSnapshot.equipment.find(
        (item) => item.id === 'spa-temperature',
      )?.currentTemperatureC;
      const equipment = receivedSnapshot.equipment.map((item) => {
        const pending = this.pendingStates.get(item.id);
        let currentItem = item;
        if (pending) {
          const matches = Object.entries(pending.values).every(([key, value]) => {
            const actual = item[key as keyof EquipmentState];
            return typeof actual === 'number' && typeof value === 'number'
              ? Math.abs(actual - value) < 0.06
              : actual === value;
          });
          if (matches || pending.expiresAt <= Date.now()) {
            this.pendingStates.delete(item.id);
          } else {
            currentItem = { ...item, ...pending.values };
          }
        }
        if (currentItem.id === 'pool-heater' || currentItem.id === 'heat-pump') {
          return { ...currentItem, currentTemperatureC: poolTemperature };
        }
        if (currentItem.id === 'spa-heater') {
          return { ...currentItem, currentTemperatureC: spaTemperature };
        }
        return currentItem;
      });
      const snapshot = { ...receivedSnapshot, equipment };
      this.snapshot = snapshot;
      if (previous && !settling) this.logExternalChanges(previous.equipment, snapshot.equipment);
      if (this.config.diagnosticMode) this.log.debug(`Sanitized snapshot: ${JSON.stringify(redact(snapshot))}`);
      if (initial) {
        this.discover(snapshot.equipment);
        this.discovered = true;
      }
      if (this.refreshFailing) this.log.info('iAquaLink is reachable again.');
      this.refreshFailing = false;
      for (const item of snapshot.equipment) this.handlers.get(item.id)?.update(item);
      if (!initial) void this.matterPublisher.update(snapshot.equipment);
    } catch (error) {
      // Warn once per outage; repeating it on every poll while the
      // controller is offline would flood the log.
      const message = `Refresh failed: ${String(error)}`;
      if (this.refreshFailing) {
        this.log.debug(message);
      } else {
        this.log.warn(`${message} Will keep retrying every poll.`);
      }
      this.refreshFailing = true;
    }
  }

  // Report user-controllable state that changed between two polls without a
  // HAP/Matter command of ours behind it - e.g. from the iAquaLink app, the
  // panel, or a schedule. Sensor readings and the heater's running/idle
  // action are left out: they drift on their own and would flood the log.
  private logExternalChanges(before: EquipmentState[], after: EquipmentState[]): void {
    const temperature = (value: number) => `${value.toFixed(1)}°C`;
    for (const item of after) {
      const old = before.find((candidate) => candidate.id === item.id);
      if (!old) continue;
      const changes: string[] = [];
      if (old.on !== undefined && item.on !== undefined && old.on !== item.on) {
        changes.push(item.on ? 'turned on' : 'turned off');
      }
      if (old.mode !== undefined && item.mode !== undefined && old.mode !== item.mode) {
        changes.push(`mode ${old.mode} -> ${item.mode}`);
      }
      const setpoints = [
        ['heating setpoint', old.targetTemperatureC, item.targetTemperatureC],
        ['cooling setpoint', old.coolingTargetTemperatureC, item.coolingTargetTemperatureC],
      ] as const;
      for (const [label, from, to] of setpoints) {
        if (from !== undefined && to !== undefined && Math.abs(from - to) >= 0.06) {
          changes.push(`${label} ${temperature(from)} -> ${temperature(to)}`);
        }
      }
      if (old.lightProgram !== undefined && item.lightProgram !== undefined
        && old.lightProgram !== item.lightProgram) {
        changes.push(`light program ${old.lightProgram} -> ${item.lightProgram}`);
      }
      if (changes.length) {
        this.log.info(`${item.name} (${item.id}) changed outside HomeKit/Matter: ${changes.join(', ')}`);
      }
    }
  }

  private rememberPending(id: EquipmentId, values: Partial<EquipmentState>): void {
    const existing = this.pendingStates.get(id)?.values ?? {};
    this.pendingStates.set(id, {
      values: { ...existing, ...values },
      // iAquaLink can return its pre-command state for one or more polls.
      expiresAt: Date.now() + Math.max(60_000, (this.config.pollIntervalSeconds ?? 30) * 2_000),
    });
  }

  // Push the just-commanded value to HAP/Matter immediately, instead of
  // waiting for the next refresh to pick it up from a fresh cloud poll.
  // Controllers watch for the characteristic itself to change, not for our
  // write handler's promise to resolve, so a value that only appears once a
  // cloud round-trip completes reads as an unacknowledged command and gets
  // resent - regardless of how quickly that promise resolves.
  private applyOptimisticUpdate(id: EquipmentId, values: Partial<EquipmentState>): void {
    this.rememberPending(id, values);
    const current = this.snapshot?.equipment.find((item) => item.id === id);
    if (!current) return;
    const optimistic = { ...current, ...values };
    this.handlers.get(id)?.update(optimistic);
    void this.matterPublisher.update([optimistic]);
  }

  private discover(equipment: EquipmentState[]): void {
    for (const [index, item] of equipment.entries()) {
      const uuid = this.api.hap.uuid.generate(`iaqualink:${item.id}`);
      let accessory = this.cachedAccessories.find((candidate) => candidate.UUID === uuid);
      if (!accessory) {
        accessory = new this.api.platformAccessory(item.name, uuid);
        accessory.context.equipmentId = item.id;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      if (item.id === 'heat-pump') equipment[index] = this.stabilizeHeatPumpKind(item, accessory);
      this.handlers.set(item.id, new HapEquipmentAccessory(this, accessory, equipment[index]));
    }
    const valid = new Set(equipment.map((item) => this.api.hap.uuid.generate(`iaqualink:${item.id}`)));
    const stale = this.cachedAccessories.filter((accessory) => !valid.has(accessory.UUID));
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    this.matterPublisher.publish(equipment);
    void this.matterPublisher.update(equipment);
  }

  // The heat pump's chiller capability is only known for certain once a
  // snapshot shows positive evidence of it (an explicit flag, a cooling
  // setpoint, or a chill mode reading); a snapshot lacking that evidence just
  // means the cloud API hasn't reported it on this poll, not that the
  // hardware lost the capability. Since the composed Matter device type is
  // only ever submitted once, on the first snapshot after a (re)connect, a
  // single incomplete poll right after a reboot would otherwise permanently
  // misrepresent a heat+cool pump as heating-only for that run, which Homebridge's
  // Matter cache treats as a feature mismatch requiring an endpoint rebuild -
  // surfacing to Matter controllers as a brand-new device. Persisting the
  // capability in the cached accessory's context (once observed) and treating
  // it as sticky avoids re-deriving it from scratch on every restart.
  private stabilizeHeatPumpKind(item: EquipmentState, accessory: PlatformAccessory): EquipmentState {
    if (item.kind === 'heat-cool-thermostat') {
      accessory.context.chillAvailable = true;
      return item;
    }
    if (accessory.context.chillAvailable !== true) return item;
    return {
      ...item,
      name: 'Heat Pump / Chiller',
      kind: 'heat-cool-thermostat',
      mode: item.on ? 'cool' : 'off',
      metadata: { ...item.metadata, coolingOnly: true },
    };
  }

  private async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.provider.disconnect();
  }
}
