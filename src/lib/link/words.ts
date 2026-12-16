/**
 * The 256 confirmation words for device linking (protocol v1).
 *
 * Both screens show four of these, picked by the first four
 * transcript bytes, and the user confirms they match on both
 * devices before either side pins the other's identity. That
 * comparison is what defeats a LAN man-in-the-middle, so the
 * list is part of the wire protocol: every ClipKeep client
 * carries this exact list in this exact order, and the link
 * test pins its length, uniqueness and a checksum. Changing a
 * word changes every confirmation phrase — treat it as frozen
 * for v1.
 *
 * Words are short, concrete and easy to tell apart when read
 * aloud across a desk; no two share a first syllable sound
 * closely enough to confuse in normal speech.
 */
export const CONFIRM_WORDS: readonly string[] = [
  // Animals (0–31)
  'otter', 'badger', 'falcon', 'heron', 'lynx', 'marmot', 'osprey', 'puffin',
  'quokka', 'raven', 'sable', 'tapir', 'urchin', 'viper', 'walrus', 'yak',
  'zebra', 'alpaca', 'bison', 'cobra', 'donkey', 'egret', 'ferret', 'gecko',
  'hyena', 'ibis', 'jaguar', 'koala', 'lemur', 'moose', 'newt', 'ocelot',
  // Landscape (32–63)
  'amber', 'birch', 'cedar', 'dune', 'ember', 'fjord', 'glacier', 'harbor',
  'island', 'juniper', 'kelp', 'lagoon', 'meadow', 'nectar', 'ocean', 'pebble',
  'quartz', 'ridge', 'summit', 'tundra', 'umbra', 'valley', 'willow', 'yarrow',
  'zephyr', 'acorn', 'basalt', 'canyon', 'delta', 'eclipse', 'fern', 'grove',
  // Objects (64–95)
  'anchor', 'basket', 'candle', 'domino', 'easel', 'feather', 'goblet', 'hammer',
  'inkwell', 'jacket', 'kettle', 'lantern', 'magnet', 'needle', 'oven', 'paddle',
  'quill', 'ribbon', 'saddle', 'trumpet', 'umbrella', 'violin', 'wagon', 'yarn',
  'zipper', 'apron', 'button', 'compass', 'drawer', 'envelope', 'funnel', 'glove',
  // Food (96–127)
  'almond', 'basil', 'carrot', 'dumpling', 'elderberry', 'fig', 'ginger', 'hazelnut',
  'icing', 'jalapeno', 'kiwi', 'lemon', 'mango', 'nutmeg', 'olive', 'papaya',
  'quince', 'radish', 'sorbet', 'tangerine', 'vanilla', 'waffle', 'yam', 'zucchini',
  'apricot', 'bagel', 'cashew', 'date', 'espresso', 'fennel', 'grape', 'honeydew',
  // Materials and colours (128–159)
  'azure', 'bronze', 'copper', 'denim', 'emerald', 'flint', 'garnet', 'honey',
  'indigo', 'jade', 'khaki', 'lilac', 'marble', 'nickel', 'onyx', 'pearl',
  'ruby', 'silver', 'topaz', 'umber', 'violet', 'walnut', 'yellow', 'zinc',
  'alabaster', 'beige', 'coral', 'diamond', 'ebony', 'fuchsia', 'golden', 'ivory',
  // Places and sky (160–191)
  'atlas', 'beacon', 'comet', 'desert', 'estuary', 'forest', 'geyser', 'horizon',
  'isthmus', 'jungle', 'knoll', 'lighthouse', 'mesa', 'nebula', 'oasis', 'prairie',
  'quarry', 'reef', 'savanna', 'temple', 'upland', 'vortex', 'waterfall', 'yardang',
  'zenith', 'archipelago', 'bayou', 'cliff', 'grotto', 'inlet', 'jetty', 'crater',
  // Abstract and motion (192–223)
  'breeze', 'cipher', 'drift', 'echo', 'fable', 'glimmer', 'harvest', 'impulse',
  'journey', 'kindle', 'lullaby', 'mosaic', 'nomad', 'odyssey', 'pioneer', 'quest',
  'riddle', 'solace', 'tapestry', 'voyage', 'whisper', 'yearning', 'aurora', 'ballad',
  'cascade', 'daybreak', 'emberglow', 'firefly', 'garden', 'hammock', 'inkling', 'jubilee',
  // Tools and craft (224–255)
  'anvil', 'bellows', 'chisel', 'dowel', 'etching', 'forge', 'gimlet', 'hinge',
  'ironwork', 'jointer', 'kiln', 'lathe', 'mallet', 'notch', 'oakum', 'plane',
  'quiver', 'rasp', 'spindle', 'trowel', 'utensil', 'vise', 'wrench', 'yardstick',
  'zither', 'awl', 'brace', 'clamp', 'drill', 'edger', 'fret', 'gauge',
];
