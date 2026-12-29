import { describe, expect, it } from 'vitest';
import {
  hueSaturationToXy, iclColorId, iclProgramName, nearestIclProgram, nearestProgram, xyToHueSaturation,
} from '../src/util/light-colors.js';

describe('nearestProgram', () => {
  it('maps blue to Caribbean Blue', () => expect(nearestProgram(203, 82)).toBe('Caribbean Blue'));
  it('maps magenta to Magenta', () => expect(nearestProgram(302, 90)).toBe('Magenta'));
});

describe('Infinite WaterColors colors', () => {
  // As reported by an RS-6 after each color_id was sent to two zones.
  const reported = [
    'Alpine White', 'Sky Blue', 'Cobalt Blue', 'Caribbean Blue', 'Spring Green',
    'Emerald Green', 'Emerald Rose', 'Magenta', 'Violet', 'Slow Color Splash',
    'Fast Color Splash', 'America The Beautiful', 'Fat Tuesday', 'Disco Tech', 'Ruby Red',
  ];
  it('uses the verified color numbers in both directions', () => {
    for (const [index, program] of reported.entries()) {
      expect(iclColorId(program)).toBe(index + 1);
      expect(iclProgramName(index + 1)).toBe(program);
    }
  });
  it('reports the stored custom color but never offers it as a program', () => {
    expect(iclProgramName(16)).toBe('Custom Color');
    expect(iclColorId('Custom Color')).toBeUndefined();
  });
  it.each([0, 17, NaN])('has no name for zoneColor %s', (id) => expect(iclProgramName(id)).toBeUndefined());
  it.each([
    [220, 88, 'Cobalt Blue'], [133, 70, 'Spring Green'], [0, 100, 'Ruby Red'], [302, 90, 'Magenta'],
    [0, 0, 'Alpine White'], [350, 10, 'Alpine White'], [350, 55, 'Emerald Rose'],
  ])('maps hue %i saturation %i to %s', (hue, saturation, program) => {
    expect(nearestIclProgram(hue, saturation)).toBe(program);
  });
  it('never offers Ruby Red to relay lights', () => expect(nearestProgram(354, 90)).not.toBe('Ruby Red'));
  it.each([
    ['red', 0.64, 0.33, 0], ['green', 0.3, 0.6, 120], ['blue', 0.15, 0.06, 240],
  ])('converts the sRGB %s primary from xy', (_name, x, y, hue) => {
    const color = xyToHueSaturation(x, y);
    expect(Math.min(Math.abs(color.hue - hue), 360 - Math.abs(color.hue - hue))).toBeLessThan(2);
    expect(color.saturation).toBeGreaterThan(95);
  });
  it.each([[0, 100], [133, 70], [220, 88], [302, 90], [354, 90]])('round-trips hue %i saturation %i through xy', (hue, saturation) => {
    const { x, y } = hueSaturationToXy(hue, saturation);
    const back = xyToHueSaturation(x, y);
    expect(Math.min(Math.abs(back.hue - hue), 360 - Math.abs(back.hue - hue))).toBeLessThan(1);
    expect(Math.abs(back.saturation - saturation)).toBeLessThan(1);
  });
  it('converts white and unusable xy to no saturation', () => {
    expect(xyToHueSaturation(0.3127, 0.329).saturation).toBeLessThan(2);
    expect(xyToHueSaturation(0, 0)).toEqual({ hue: 0, saturation: 0 });
  });
});
