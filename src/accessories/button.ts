import type { Service } from 'homebridge';

import { CtrlPiAccessory } from './base.js';
import type { WebhookEvent } from '../types.js';

/** A release later than this is a long press. */
const LONG_PRESS_DELAY = 1500;
/** The window a press is decided in, measured from its 1. */
const PRESS_WINDOW = 3000;
/** A 0 this long after another 0 is a new tap, not the agent repeating the last one. */
const LONE_TAP_GAP = 2000;

/**
 * A momentary button on a GPIO input, as a StatelessProgrammableSwitch.
 *
 * The agents send at most one webhook per pin every 200 ms, so a quick tap's release
 * may go unreported. A press is decided from its 1, within 3 s:
 * - a second 1 is a double press
 * - a 0 after 1.5 s is a long press
 * - otherwise (a 0 before 1.5 s, or no 0 at all) a single press, at 3 s
 *
 * The ESP32 and Pico agents send a pin's value as it is when the webhook goes out, not as
 * it was at the edge, so a quick tap can arrive as a lone 0 (its 1 never seen), often sent
 * twice about 1.3 s apart. A 0 that follows another 0 by more than LONE_TAP_GAP counts as a
 * tap: a press already released. A 0 sooner than that is taken for the repeat, so two taps
 * under 2 s apart from those agents make one press; a 0 after a 1 is that 1's release.
 */
export class ButtonAccessory extends CtrlPiAccessory {
  private pressedAt?: number;
  private released = false;
  private lastPressed = false;
  private lastEdgeAt = 0;
  private windowTimer?: NodeJS.Timeout;

  protected createService(): Service {
    const { Service: S, Characteristic: C } = this.platform;
    const service = this.accessory.getService(S.StatelessProgrammableSwitch)
      ?? this.accessory.addService(S.StatelessProgrammableSwitch, this.device.name);
    // A stateless switch has no readable state, so there is no onGet to wire.
    service.getCharacteristic(C.ProgrammableSwitchEvent);
    return service;
  }

  watchedPins(): number[] {
    return this.device.gpio === undefined ? [] : [this.device.gpio];
  }

  async configureAgent(): Promise<void> {
    if (this.device.gpio === undefined) {
      throw new Error(`Button '${this.device.name}' has no gpio.`);
    }
    await this.configureOwnPin({
      name: this.device.name,
      type: 'input',
      pullup: this.device.pullup ?? 'up',
      reversed: this.device.reversed ?? false,
      watched: true,
    });
  }

  onEvent(event: WebhookEvent): void {
    this.edge(event.value === 1);
  }

  private edge(pressed: boolean): void {
    const { Characteristic: C } = this.platform;
    const now = Date.now();
    const loneTap = !pressed && !this.lastPressed && now - this.lastEdgeAt > LONE_TAP_GAP;
    this.lastPressed = pressed;
    this.lastEdgeAt = now;
    if (pressed || loneTap) {
      if (this.pressedAt !== undefined) {
        this.done(C.ProgrammableSwitchEvent.DOUBLE_PRESS, 'double press');
        return;
      }
      this.pressedAt = now;
      this.released = loneTap;   // a lone tap's 0 is its release
      this.windowTimer = setTimeout(
        () => this.done(C.ProgrammableSwitchEvent.SINGLE_PRESS, 'single press'), PRESS_WINDOW);
      this.windowTimer.unref();
      return;
    }

    if (this.pressedAt === undefined || this.released) {
      return;   // no press open, or its release already seen
    }
    if (Date.now() - this.pressedAt < LONG_PRESS_DELAY) {
      this.released = true;   // short: the window timer fires the single press
      return;
    }
    this.done(C.ProgrammableSwitchEvent.LONG_PRESS, 'long press');
  }

  private done(event: number, label: string): void {
    clearTimeout(this.windowTimer);
    this.windowTimer = undefined;
    this.pressedAt = undefined;
    this.log.info(`${this.tag} ${this.where} - ${label}`);
    this.service.updateCharacteristic(this.platform.Characteristic.ProgrammableSwitchEvent, event);
  }
}
