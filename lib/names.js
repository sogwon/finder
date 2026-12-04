'use strict';

const crypto = require('node:crypto');

// 형용사 100개 × 명사 200개 = 20,000가지 조합. 끝에 두 자리 숫자가 붙는다.
const ADJECTIVES = [
  'agile', 'airy', 'amber', 'apt', 'azure', 'bold', 'brave', 'breezy', 'bright', 'brisk',
  'calm', 'candid', 'cheery', 'chief', 'civil', 'clean', 'clear', 'clever', 'cosmic', 'cozy',
  'crisp', 'dapper', 'daring', 'deft', 'eager', 'early', 'easy', 'elated', 'epic', 'fair',
  'fancy', 'fine', 'fleet', 'fond', 'fresh', 'gentle', 'glad', 'gleeful', 'golden', 'grand',
  'great', 'happy', 'hardy', 'hearty', 'honest', 'humble', 'ideal', 'jolly', 'jovial', 'keen',
  'kind', 'lively', 'loyal', 'lucid', 'lucky', 'lunar', 'major', 'mellow', 'merry', 'mighty',
  'modest', 'neat', 'nimble', 'noble', 'novel', 'peppy', 'plucky', 'polite', 'prime', 'proud',
  'pure', 'quick', 'quiet', 'rapid', 'ready', 'regal', 'rosy', 'royal', 'shiny', 'silver',
  'smart', 'snappy', 'snug', 'solar', 'sparkly', 'spry', 'steady', 'stellar', 'sunny', 'super',
  'swift', 'tidy', 'trusty', 'upbeat', 'vast', 'vivid', 'warm', 'wise', 'witty', 'zesty',
];
const NOUNS = [
  'acorn', 'alder', 'alpaca', 'anchor', 'apple', 'aspen', 'aster', 'atlas', 'badger', 'bamboo',
  'basil', 'bay', 'beacon', 'bear', 'beaver', 'birch', 'bison', 'bloom', 'bluff', 'breeze',
  'bridge', 'brook', 'canyon', 'cedar', 'cherry', 'cliff', 'cloud', 'clover', 'coast', 'comet',
  'coral', 'cove', 'crane', 'creek', 'crest', 'cricket', 'daisy', 'dawn', 'deer', 'delta',
  'dew', 'dolphin', 'dove', 'dune', 'eagle', 'echo', 'elk', 'ember', 'falcon', 'fern',
  'field', 'finch', 'fjord', 'flame', 'flint', 'forest', 'fox', 'frost', 'garden', 'gecko',
  'glade', 'glen', 'grove', 'gull', 'harbor', 'hare', 'hawk', 'hazel', 'heron', 'hill',
  'hollow', 'honey', 'horizon', 'ibis', 'iris', 'island', 'ivy', 'jade', 'jasper', 'jay',
  'juniper', 'kelp', 'kite', 'kiwi', 'koala', 'lagoon', 'lake', 'lantern', 'lark', 'laurel',
  'leaf', 'lemon', 'lilac', 'lily', 'linden', 'lotus', 'lynx', 'magnet', 'mango', 'maple',
  'marble', 'marsh', 'meadow', 'mesa', 'mint', 'mist', 'moon', 'moss', 'moth', 'nebula',
  'nest', 'newt', 'north', 'oak', 'oasis', 'ocean', 'olive', 'opal', 'orbit', 'orchid',
  'oriole', 'osprey', 'otter', 'owl', 'panda', 'path', 'peach', 'peak', 'pearl', 'pebble',
  'pelican', 'penguin', 'peony', 'petal', 'pine', 'planet', 'plum', 'pond', 'poppy', 'prairie',
  'puffin', 'quail', 'quartz', 'quokka', 'rabbit', 'rain', 'raven', 'reef', 'ridge', 'river',
  'robin', 'rose', 'sage', 'salmon', 'sand', 'seal', 'shell', 'shore', 'sky', 'snow',
  'sparrow', 'spring', 'spruce', 'star', 'stone', 'stork', 'stream', 'summit', 'sun', 'swan',
  'thistle', 'thrush', 'tide', 'tiger', 'trail', 'tulip', 'tundra', 'turtle', 'valley', 'violet',
  'walrus', 'wave', 'whale', 'willow', 'wind', 'wolf', 'wren', 'yarrow', 'zebra', 'zephyr',
  'arbor', 'cactus', 'canary', 'falls', 'geyser', 'harvest', 'meteor', 'pepper', 'saffron', 'timber',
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

/** DNS 레이블로 쓸 수 있는 이름인지. */
function isValidName(name) {
  return typeof name === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
}

module.exports = { generateName, isValidName, ADJECTIVES, NOUNS };
