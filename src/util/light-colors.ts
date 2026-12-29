export interface LightColor { program: string; hue: number; saturation: number; brightness: number }

export const LIGHT_COLORS: LightColor[] = [
  { program: 'Alpine White', hue: 190, saturation: 12, brightness: 100 },
  { program: 'Sky Blue', hue: 196, saturation: 65, brightness: 100 },
  { program: 'Cobalt Blue', hue: 220, saturation: 88, brightness: 90 },
  { program: 'Caribbean Blue', hue: 203, saturation: 82, brightness: 95 },
  { program: 'Spring Green', hue: 133, saturation: 70, brightness: 90 },
  { program: 'Emerald Green', hue: 155, saturation: 80, brightness: 80 },
  { program: 'Emerald Rose', hue: 350, saturation: 55, brightness: 90 },
  { program: 'Magenta', hue: 302, saturation: 90, brightness: 95 },
  { program: 'Violet', hue: 285, saturation: 70, brightness: 95 },
];

/** Fixed colors of an Infinite WaterColors (ICL) zone. Ruby Red exists only on ICL zones. */
const ICL_FIXED_COLORS: LightColor[] = [
  ...LIGHT_COLORS,
  { program: 'Ruby Red', hue: 354, saturation: 90, brightness: 90 },
];

/**
 * ICL `color_id` values, which the controller also reports back as `zoneColor`.
 * Verified on an RS-6 by sending each one to two zones. They differ from the
 * relay-light program numbers and from the table in iaqualink-py, which puts
 * Ruby Red at 8 and shifts Magenta through Disco Tech up by one.
 */
const ICL_COLOR_IDS: Record<string, number> = {
  'Alpine White': 1, 'Sky Blue': 2, 'Cobalt Blue': 3, 'Caribbean Blue': 4,
  'Spring Green': 5, 'Emerald Green': 6, 'Emerald Rose': 7, Magenta: 8, Violet: 9,
  'Slow Color Splash': 10, 'Fast Color Splash': 11, 'America The Beautiful': 12,
  'Fat Tuesday': 13, 'Disco Tech': 14, 'Ruby Red': 15,
};
/** Selecting 16 shows the zone's stored custom color. Reported, never sent. */
const ICL_CUSTOM_COLOR_ID = 16;

export function iclColorId(program: string): number | undefined {
  return Object.hasOwn(ICL_COLOR_IDS, program) ? ICL_COLOR_IDS[program] : undefined;
}

/** Name for a reported `zoneColor`; undefined while the zone is off (it reports 0). */
export function iclProgramName(colorId: number): string | undefined {
  if (colorId === ICL_CUSTOM_COLOR_ID) return 'Custom Color';
  return Object.keys(ICL_COLOR_IDS).find((program) => ICL_COLOR_IDS[program] === colorId);
}

/** Color to display for a program; undefined for shows and the custom color, which have no single known hue. */
export function iclFixedColor(program?: string): LightColor | undefined {
  return ICL_FIXED_COLORS.find((candidate) => candidate.program === program);
}

export function nearestIclProgram(hue: number, saturation: number): string {
  // Hue is meaningless near white, where a hue match would pick a pink or red.
  return saturation < 20 ? 'Alpine White' : nearestProgram(hue, saturation, ICL_FIXED_COLORS);
}

/** Hue (0-360) and saturation (0-100) to CIE 1931 xy (0-1), at full brightness. */
export function hueSaturationToXy(hue: number, saturation: number): { x: number; y: number } {
  const channel = (offset: number) => {
    const sector = (offset + hue / 60) % 6;
    const value = 1 - (saturation / 100) * Math.max(0, Math.min(sector, 4 - sector, 1));
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [channel(5), channel(3), channel(1)];
  const X = r * 0.4124 + g * 0.3576 + b * 0.1805;
  const Y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const Z = r * 0.0193 + g * 0.1192 + b * 0.9505;
  return { x: X / (X + Y + Z), y: Y / (X + Y + Z) };
}

/** CIE 1931 xy (0-1) to hue (0-360) and saturation (0-100), at full brightness. */
export function xyToHueSaturation(x: number, y: number): { hue: number; saturation: number } {
  if (y <= 0) return { hue: 0, saturation: 0 };
  const X = x / y;
  const Z = (1 - x - y) / y;
  const linear = [
    X * 3.2406 - 1.5372 - Z * 0.4986,
    -X * 0.9689 + 1.8758 + Z * 0.0415,
    X * 0.0557 - 0.2040 + Z * 1.0570,
  ].map((value) => Math.max(0, value));
  const peak = Math.max(...linear);
  if (peak === 0) return { hue: 0, saturation: 0 };
  const [r, g, b] = linear.map((value) => {
    const scaled = value / peak;
    return scaled <= 0.0031308 ? scaled * 12.92 : 1.055 * (scaled ** (1 / 2.4)) - 0.055;
  });
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (delta === 0) return { hue: 0, saturation: 0 };
  const sector = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { hue: (sector * 60 + 360) % 360, saturation: (delta / max) * 100 };
}

export function nearestProgram(hue: number, saturation: number, colors = LIGHT_COLORS): string {
  const distance = (candidate: LightColor) => {
    const hueDelta = Math.min(Math.abs(candidate.hue - hue), 360 - Math.abs(candidate.hue - hue)) / 180;
    const saturationDelta = Math.abs(candidate.saturation - saturation) / 100;
    return (hueDelta * hueDelta) + (saturationDelta * saturationDelta * 0.35);
  };
  return [...colors].sort((a, b) => distance(a) - distance(b))[0].program;
}

export function colorForProgram(program?: string): LightColor {
  return LIGHT_COLORS.find((candidate) => candidate.program === program) ?? LIGHT_COLORS[0];
}
