'use strict';

const crypto = require('node:crypto');

// 형용사 500개 × 명사 500개 = 250,000가지 조합. 끝에 두 자리 숫자가 붙는다.
// 단어를 더할 때는 짧은 것을 우선하고, 부정적인 뜻이 있는 단어와 두 목록에 겹치는 단어는 넣지 않는다.
const ADJECTIVES = [
  'able', 'ace', 'active', 'adept', 'adored', 'adroit', 'aerial', 'aero', 'agile', 'airy',
  'alert', 'alive', 'allied', 'alpine', 'amazing', 'amber', 'ample', 'amused', 'apt', 'aqua',
  'arctic', 'arty', 'astral', 'astute', 'avian', 'avid', 'awake', 'aware', 'azure', 'balmy',
  'balsa', 'beaming', 'beige', 'best', 'big', 'blessed', 'blithe', 'boho', 'bold', 'bonny',
  'boreal', 'bouncy', 'brainy', 'brave', 'breezy', 'bright', 'brisk', 'bronze', 'bubbly', 'buoyant',
  'bushy', 'calm', 'candid', 'canny', 'caring', 'casual', 'catchy', 'cheery', 'chic', 'chief',
  'chill', 'chipper', 'chirpy', 'choice', 'chosen', 'civil', 'classic', 'classy', 'clean', 'clear',
  'clever', 'coastal', 'cobalt', 'comfy', 'cool', 'copper', 'cordial', 'cosmic', 'cozy', 'crisp',
  'cuddly', 'curious', 'curly', 'cute', 'cyan', 'dainty', 'dandy', 'dapper', 'daring', 'dear',
  'decent', 'deep', 'deft', 'deluxe', 'devoted', 'dewy', 'direct', 'divine', 'downy', 'dreamy',
  'dual', 'dulcet', 'dynamic', 'eager', 'early', 'earnest', 'earthy', 'easy', 'elated', 'elegant',
  'elite', 'eminent', 'engaged', 'epic', 'equal', 'even', 'exact', 'extra', 'fab', 'fabled',
  'fair', 'famous', 'fancy', 'fast', 'fave', 'festive', 'fine', 'firm', 'fit', 'five',
  'fizzy', 'fleet', 'floral', 'fluent', 'fluffy', 'fluid', 'flying', 'foamy', 'focal', 'fond',
  'formal', 'four', 'frank', 'free', 'fresh', 'frilly', 'frosty', 'frugal', 'full', 'fun',
  'funky', 'funny', 'fuzzy', 'gallant', 'game', 'genial', 'gentle', 'genuine', 'giant', 'gifted',
  'gilded', 'giving', 'glad', 'glam', 'glassy', 'gleeful', 'global', 'glossy', 'glowing', 'glowy',
  'golden', 'good', 'grand', 'grassy', 'great', 'green', 'hale', 'handy', 'happy', 'hardy',
  'healthy', 'hearty', 'helpful', 'herby', 'heroic', 'hilly', 'hip', 'homey', 'honest', 'hopeful',
  'huge', 'humble', 'iced', 'iconic', 'ideal', 'indigo', 'inky', 'inland', 'inner', 'ivory',
  'jaunty', 'jazzy', 'jokey', 'jolly', 'jovial', 'joyful', 'joyous', 'jumbo', 'just', 'keen',
  'key', 'kind', 'kindly', 'large', 'lavish', 'leafy', 'lean', 'learned', 'legal', 'lemony',
  'level', 'light', 'likable', 'limber', 'limpid', 'linear', 'live', 'lively', 'loamy', 'local',
  'lofty', 'lovely', 'loving', 'loyal', 'lucid', 'lucky', 'lunar', 'lush', 'lyric', 'lyrical',
  'magic', 'magical', 'main', 'major', 'malty', 'marine', 'mauve', 'mega', 'mellow', 'merry',
  'metal', 'mighty', 'mild', 'milky', 'mindful', 'mini', 'minty', 'misty', 'mobile', 'model',
  'modern', 'modest', 'moral', 'mossy', 'mutual', 'mystic', 'natty', 'natural', 'near', 'neat',
  'new', 'newsy', 'next', 'nice', 'nifty', 'nimble', 'nine', 'noble', 'nordic', 'notable',
  'novel', 'oaken', 'oaky', 'oaty', 'ochre', 'olden', 'open', 'optic', 'organic', 'ornate',
  'outer', 'oval', 'paper', 'pastel', 'patient', 'peachy', 'pearly', 'peppy', 'perfect', 'piney',
  'pink', 'pithy', 'placid', 'plaid', 'playful', 'pleased', 'plucky', 'plus', 'plush', 'poetic',
  'poised', 'polar', 'polite', 'popular', 'posh', 'pretty', 'primal', 'prime', 'prize', 'prized',
  'pro', 'prompt', 'proper', 'proud', 'proven', 'pure', 'quaint', 'quick', 'quiet', 'quirky',
  'rad', 'radiant', 'rapid', 'rapt', 'rare', 'ready', 'real', 'red', 'refined', 'regal',
  'relaxed', 'rested', 'rich', 'ripe', 'ritzy', 'robust', 'roomy', 'rooted', 'rosy', 'round',
  'roving', 'royal', 'rugged', 'rural', 'russet', 'rustic', 'safe', 'sandy', 'sane', 'satin',
  'savvy', 'scenic', 'seaside', 'secure', 'sepia', 'serene', 'sharp', 'shining', 'shiny', 'silken',
  'silky', 'silver', 'sincere', 'skilled', 'sleek', 'smart', 'smiley', 'smiling', 'smooth', 'snappy',
  'snowy', 'snug', 'soapy', 'soaring', 'social', 'soft', 'solar', 'solid', 'solo', 'sonic',
  'sound', 'sparkly', 'spicy', 'spiffy', 'sporty', 'spry', 'stable', 'starlit', 'starry', 'steady',
  'stellar', 'stoic', 'strong', 'sturdy', 'stylish', 'suave', 'sublime', 'subtle', 'sugary', 'sunlit',
  'sunny', 'super', 'superb', 'sure', 'sweet', 'swell', 'swift', 'sylvan', 'tall', 'tan',
  'tangy', 'tasty', 'tawny', 'tender', 'thrifty', 'tidal', 'tidy', 'tiered', 'timely', 'tinted',
  'tiny', 'tiptop', 'toasty', 'tonal', 'top', 'total', 'trendy', 'trim', 'triple', 'true',
  'trusty', 'tufted', 'tuned', 'tuneful', 'twin', 'uber', 'ultra', 'umber', 'unified', 'unique',
  'united', 'upbeat', 'upper', 'upright', 'urban', 'usable', 'useful', 'valiant', 'valid', 'valued',
  'vast', 'velvet', 'verdant', 'vernal', 'viable', 'vibrant', 'vintage', 'visual', 'vital', 'vivid',
  'vocal', 'warm', 'wavy', 'waxy', 'welcome', 'well', 'whole', 'wide', 'wild', 'willing',
  'windy', 'winged', 'winning', 'winsome', 'wintry', 'wise', 'witty', 'wooden', 'woodsy', 'woolly',
  'worthy', 'woven', 'young', 'yummy', 'zany', 'zen', 'zesty', 'zingy', 'zippy', 'zonal',
];
const NOUNS = [
  'abbey', 'acorn', 'alder', 'aloe', 'alpaca', 'anchor', 'angel', 'ant', 'apple', 'arbor',
  'arc', 'arch', 'aria', 'ark', 'art', 'aspen', 'aster', 'atlas', 'atom', 'auk',
  'aura', 'badge', 'badger', 'bagel', 'bamboo', 'band', 'bank', 'bark', 'barn', 'basil',
  'bay', 'beach', 'beacon', 'bead', 'beam', 'bean', 'bear', 'beaver', 'bee', 'beet',
  'bell', 'belt', 'berry', 'bike', 'birch', 'bird', 'bison', 'bloom', 'board', 'boat',
  'book', 'boot', 'bow', 'bowl', 'box', 'bread', 'breeze', 'bridge', 'brook', 'brush',
  'bud', 'bulb', 'bun', 'buoy', 'cab', 'cabin', 'cactus', 'cake', 'calf', 'camel',
  'camp', 'canary', 'candy', 'canoe', 'canyon', 'cap', 'card', 'cart', 'cat', 'cave',
  'cedar', 'cello', 'chai', 'chalk', 'charm', 'cherry', 'chime', 'chip', 'chord', 'city',
  'clay', 'cliff', 'cloud', 'clover', 'club', 'coast', 'coat', 'cocoa', 'cog', 'coin',
  'colt', 'comet', 'cone', 'cook', 'coral', 'cord', 'cork', 'corn', 'cove', 'crane',
  'creek', 'crest', 'cricket', 'crow', 'cub', 'cube', 'cup', 'daisy', 'dale', 'dart',
  'dawn', 'day', 'deck', 'deer', 'delta', 'den', 'desk', 'dew', 'dial', 'dice',
  'disk', 'dock', 'doe', 'dog', 'dolphin', 'dome', 'door', 'dot', 'dove', 'dream',
  'drum', 'duck', 'duet', 'dune', 'dusk', 'eagle', 'easel', 'echo', 'eel', 'egg',
  'elk', 'elm', 'ember', 'emu', 'fable', 'falcon', 'fan', 'fawn', 'fern', 'ferry',
  'field', 'fig', 'fin', 'finch', 'fir', 'fish', 'fjord', 'flag', 'flame', 'flax',
  'flint', 'flow', 'flute', 'foal', 'foam', 'font', 'forest', 'fork', 'form', 'fort',
  'fox', 'frog', 'frost', 'garden', 'gate', 'gecko', 'gem', 'geyser', 'gift', 'glade',
  'glen', 'gnu', 'goat', 'gold', 'golf', 'gong', 'grape', 'grove', 'guava', 'gull',
  'hall', 'harbor', 'hare', 'harp', 'harvest', 'hat', 'haven', 'hawk', 'hay', 'hazel',
  'hen', 'herb', 'hero', 'heron', 'hill', 'hive', 'home', 'honey', 'hoop', 'horizon',
  'horse', 'hub', 'hue', 'hull', 'ibis', 'ice', 'idea', 'ink', 'ion', 'iris',
  'island', 'isle', 'ivy', 'jade', 'jam', 'jar', 'jasper', 'jay', 'jazz', 'jet',
  'jib', 'joy', 'juniper', 'kale', 'kelp', 'kiln', 'king', 'kit', 'kite', 'kiwi',
  'knit', 'knot', 'koala', 'koi', 'lab', 'lagoon', 'lake', 'lamb', 'lamp', 'land',
  'lane', 'lantern', 'lark', 'laurel', 'lava', 'lawn', 'leaf', 'lei', 'lemon', 'lens',
  'lilac', 'lily', 'lime', 'linden', 'line', 'lion', 'loaf', 'loft', 'log', 'loom',
  'lotus', 'luna', 'lute', 'lynx', 'lyre', 'magnet', 'mane', 'mango', 'map', 'maple',
  'marble', 'marsh', 'mast', 'mat', 'meadow', 'memo', 'mesa', 'meteor', 'mile', 'milk',
  'mill', 'mint', 'mist', 'moon', 'moss', 'moth', 'muse', 'navy', 'nebula', 'nest',
  'net', 'newt', 'nib', 'node', 'north', 'note', 'nova', 'oak', 'oar', 'oasis',
  'oat', 'oboe', 'ocean', 'olive', 'onyx', 'opal', 'opus', 'orb', 'orbit', 'orca',
  'orchid', 'oriole', 'osprey', 'otter', 'oven', 'owl', 'page', 'pal', 'palm', 'panda',
  'park', 'path', 'paw', 'pea', 'peach', 'peak', 'pear', 'pearl', 'pebble', 'pelican',
  'pen', 'penguin', 'peony', 'pepper', 'petal', 'piano', 'pie', 'pier', 'pika', 'pin',
  'pine', 'plan', 'planet', 'plaza', 'plum', 'pod', 'poem', 'poet', 'pond', 'pony',
  'pool', 'poppy', 'port', 'prairie', 'puffin', 'pug', 'puma', 'pup', 'quail', 'quartz',
  'quay', 'quokka', 'rabbit', 'raft', 'rail', 'rain', 'ram', 'ramp', 'raven', 'ray',
  'reed', 'reef', 'rice', 'ridge', 'ring', 'river', 'road', 'robin', 'roof', 'room',
  'root', 'rose', 'ruby', 'rug', 'rye', 'saffron', 'sage', 'sail', 'salmon', 'salt',
  'sand', 'sea', 'seal', 'seed', 'shell', 'ship', 'shoe', 'shore', 'silk', 'sky',
  'sled', 'snow', 'soap', 'sofa', 'song', 'soup', 'spa', 'sparrow', 'spring', 'spruce',
  'star', 'stem', 'stone', 'stork', 'stream', 'summit', 'sun', 'surf', 'swan', 'tale',
  'tarn', 'tea', 'teal', 'team', 'tee', 'tent', 'tern', 'thistle', 'thrush', 'tide',
  'tiger', 'tile', 'timber', 'tofu', 'toy', 'trail', 'tree', 'trio', 'tub', 'tuba',
  'tulip', 'tuna', 'tundra', 'tune', 'turtle', 'twig', 'vale', 'valley', 'van', 'vase',
  'vest', 'vine', 'violet', 'wall', 'walrus', 'wand', 'wave', 'wax', 'web', 'whale',
  'willow', 'wind', 'wing', 'wolf', 'wool', 'wren', 'yak', 'yam', 'yard', 'yarn',
  'yarrow', 'yew', 'yoga', 'yolk', 'zebra', 'zephyr', 'zest', 'zinc', 'zone', 'zoo',
];

const pick = (list) => list[crypto.randomInt(list.length)];

/**
 * 예: sunny-otter-42
 * 끝의 숫자는 기본 두 자리이고, 이름이 많이 차서 겹칠 때만 digits를 늘려 부른다.
 */
function generateName(digits = 2) {
  const low = 10 ** (digits - 1);
  return `${pick(ADJECTIVES)}-${pick(NOUNS)}-${crypto.randomInt(low, low * 10)}`;
}

/**
 * 아직 쓰지 않는 이름을 고른다. isTaken(name)이 true면 다시 뽑는다.
 * 두 자리 숫자로 시작하고, 계속 겹치면 한 자리씩 늘린다.
 */
function unusedName(isTaken) {
  for (let attempt = 0; ; attempt++) {
    const name = generateName(2 + Math.floor(attempt / 20));
    if (!isTaken(name)) return name;
  }
}

/** DNS 레이블로 쓸 수 있는 이름인지. */
function isValidName(name) {
  return typeof name === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
}

module.exports = { generateName, unusedName, isValidName, ADJECTIVES, NOUNS };
