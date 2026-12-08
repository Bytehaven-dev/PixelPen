export type PalettePreset = { id: string; name: string; colors: readonly string[]; source?: string };

export const PALETTE_PRESETS: readonly PalettePreset[] = [
  {
    id: "pixelpen-24", name: "PixelPen 24",
    colors: [
      "#26232F", "#47404C", "#78646A", "#BBA89C", "#E6D8BB", "#FFF0D1", "#713D41", "#A74E3D",
      "#C7653D", "#E88A48", "#F6AA60", "#FFD382", "#343D42", "#48605B", "#69856A", "#93AA76",
      "#B7CB8A", "#D7DC9A", "#235057", "#337878", "#52A298", "#80C4AF", "#637D99", "#B0B6CC",
    ],
  },
  {
    id: "endesga-32", name: "Endesga 32", source: "https://lospec.com/palette-list/endesga-32",
    colors: [
      "#BE4A2F", "#D77643", "#EAD4AA", "#E4A672", "#B86F50", "#733E39", "#3E2731", "#A22633",
      "#E43B44", "#F77622", "#FEAE34", "#FEE761", "#63C74D", "#3E8948", "#265C42", "#193C3E",
      "#124E89", "#0099DB", "#2CE8F5", "#FFFFFF", "#C0CBDC", "#8B9BB4", "#5A6988", "#3A4466",
      "#262B44", "#181425", "#FF0044", "#68386C", "#B55088", "#F6757A", "#E8B796", "#C28569",
    ],
  },
  {
    id: "pico-8", name: "PICO-8 16", source: "https://lospec.com/palette-list/pico-8",
    colors: [
      "#000000", "#1D2B53", "#7E2553", "#008751", "#AB5236", "#5F574F", "#C2C3C7", "#FFF1E8",
      "#FF004D", "#FFA300", "#FFEC27", "#00E436", "#29ADFF", "#83769C", "#FF77A8", "#FFCCAA",
    ],
  },
  {
    id: "sweetie-16", name: "Sweetie 16", source: "https://lospec.com/palette-list/sweetie-16",
    colors: [
      "#1A1C2C", "#5D275D", "#B13E53", "#EF7D57", "#FFCD75", "#A7F070", "#38B764", "#257179",
      "#29366F", "#3B5DC9", "#41A6F6", "#73EFF7", "#F4F4F4", "#94B0C2", "#566C86", "#333C57",
    ],
  },
  {
    id: "dawnbringer-32", name: "DawnBringer 32", source: "https://lospec.com/palette-list/dawnbringer-32",
    colors: [
      "#000000", "#222034", "#45283C", "#663931", "#8F563B", "#DF7126", "#D9A066", "#EEC39A",
      "#FBF236", "#99E550", "#6ABE30", "#37946E", "#4B692F", "#524B24", "#323C39", "#3F3F74",
      "#306082", "#5B6EE1", "#639BFF", "#5FCDE4", "#CBDBFC", "#FFFFFF", "#9BADB7", "#847E87",
      "#696A6A", "#595652", "#76428A", "#AC3232", "#D95763", "#D77BBA", "#8F974A", "#8A6F30",
    ],
  },
  {
    id: "gameboy-4", name: "GameBoy 4", source: "https://lospec.com/palette-list/nintendo-gameboy-bgb",
    colors: [
      "#081820", "#346856", "#88C070", "#E0F8D0",
    ],
  },
  {
    id: "resurrect-64", name: "Resurrect 64", source: "https://lospec.com/palette-list/resurrect-64",
    colors: [
      "#2E222F", "#3E3546", "#625565", "#966C6C", "#AB947A", "#694F62", "#7F708A", "#9BABB2",
      "#C7DCD0", "#FFFFFF", "#6E2727", "#B33831", "#EA4F36", "#F57D4A", "#AE2334", "#E83B3B",
      "#FB6B1D", "#F79617", "#F9C22B", "#7A3045", "#9E4539", "#CD683D", "#E6904E", "#FBB954",
      "#4C3E24", "#676633", "#A2A947", "#D5E04B", "#FBFF86", "#165A4C", "#239063", "#1EBC73",
      "#91DB69", "#CDDF6C", "#313638", "#374E4A", "#547E64", "#92A984", "#B2BA90", "#0B5E65",
      "#0B8A8F", "#0EAF9B", "#30E1B9", "#8FF8E2", "#323353", "#484A77", "#4D65B4", "#4D9BE6",
      "#8FD3FF", "#45293F", "#6B3E75", "#905EA9", "#A884F3", "#EAADED", "#753C54", "#A24B6F",
      "#CF657F", "#ED8099", "#831C5D", "#C32454", "#F04F78", "#F68181", "#FCA790", "#FDCBB0",
    ],
  },
];
