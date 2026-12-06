import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDeck,
  canPlayCard,
  detectCombos,
  hasBlotInHand,
  compareCombinations,
  resolveTrick,
  calculateRoundScore,
} from './gameLogic';
import { Rank, Suit, TrumpType, Card } from '../types';
import { sanitizeComboList } from '../utils/firestorePayloads';

const card = (suit: Suit, rank: Rank): Card => ({
  id: `${suit}-${rank}`,
  suit,
  rank,
});

const rawCard = (suit: Suit, rank: string): Card => ({
  id: `${suit}-${rank}`,
  suit,
  rank: rank as Rank,
});

test('createDeck produces 24 unique cards', () => {
  const deck = createDeck();
  assert.equal(deck.length, 24);
  const uniqueIds = new Set(deck.map((c) => c.id));
  assert.equal(uniqueIds.size, 24);
});

test('canPlayCard enforces following suit and overtrumping', () => {
  const hand = [
    card(Suit.HEARTS, Rank.QUEEN),
    card(Suit.HEARTS, Rank.JACK),
    card(Suit.SPADES, Rank.ACE),
  ];
  const leadTrump = card(Suit.HEARTS, Rank.NINE);

  // Must follow suit
  assert.equal(
    canPlayCard(hand[2], hand, leadTrump, TrumpType.HEARTS).valid,
    false
  );
  // Must overtrump (Jack > Nine in trump)
  assert.equal(
    canPlayCard(hand[0], hand, leadTrump, TrumpType.HEARTS).valid,
    false
  );
  assert.equal(
    canPlayCard(hand[1], hand, leadTrump, TrumpType.HEARTS).valid,
    true
  );
});

test('canPlayCard enforces playing trump when void in lead suit', () => {
  const hand = [card(Suit.HEARTS, Rank.TEN), card(Suit.CLUBS, Rank.ACE)];
  const leadSpade = card(Suit.SPADES, Rank.KING);

  assert.equal(
    canPlayCard(hand[1], hand, leadSpade, TrumpType.HEARTS).valid,
    false
  );
  assert.equal(
    canPlayCard(hand[0], hand, leadSpade, TrumpType.HEARTS).valid,
    true
  );
});

test('detectCombos detects Terz, Fifty, Hundred, and Carre according to flags', () => {
  const hand = [
    card(Suit.HEARTS, Rank.NINE),
    card(Suit.HEARTS, Rank.TEN),
    card(Suit.HEARTS, Rank.JACK),
    card(Suit.HEARTS, Rank.QUEEN),
    card(Suit.HEARTS, Rank.KING),
    card(Suit.SPADES, Rank.JACK),
    card(Suit.CLUBS, Rank.JACK),
    card(Suit.DIAMONDS, Rank.JACK),
  ];

  const allCombos = detectCombos(hand, TrumpType.SPADES, true, false);
  assert.ok(allCombos.some((c) => c.type === 'Hundred' && c.points === 100));
  assert.ok(allCombos.some((c) => c.type === 'Carre' && c.points === 200));

  const noHigh = detectCombos(hand, TrumpType.SPADES, false, false);
  assert.equal(noHigh.length, 0);

  const disabled = detectCombos(hand, TrumpType.SPADES, true, true);
  assert.equal(disabled.length, 0);
});

test('detectCombos finds two separate Terzes with 7-8-9-10-J-Q-K-A order and detects Blot', () => {
  const sameSuitSplitHand = [
    rawCard(Suit.HEARTS, '7'),
    rawCard(Suit.HEARTS, '8'),
    rawCard(Suit.HEARTS, '9'),
    rawCard(Suit.HEARTS, 'J'),
    rawCard(Suit.HEARTS, 'Q'),
    rawCard(Suit.HEARTS, 'K'),
    card(Suit.CLUBS, Rank.NINE),
    card(Suit.CLUBS, Rank.ACE),
  ];
  const twoTerzes = detectCombos(sameSuitSplitHand, TrumpType.HEARTS, true, false);
  assert.equal(twoTerzes.length, 2);
  assert.equal(twoTerzes[0].type, 'Terz');
  assert.equal(twoTerzes[1].type, 'Terz');
  assert.equal(
    twoTerzes.reduce((s, c) => s + c.points, 0),
    40
  );
  assert.equal(hasBlotInHand(sameSuitSplitHand, TrumpType.HEARTS, false), true);
  assert.equal(hasBlotInHand(sameSuitSplitHand, TrumpType.SPADES, false), false);

  const twoSuitHand = [
    card(Suit.HEARTS, Rank.NINE),
    card(Suit.HEARTS, Rank.TEN),
    card(Suit.HEARTS, Rank.JACK),
    card(Suit.SPADES, Rank.QUEEN),
    card(Suit.SPADES, Rank.KING),
    card(Suit.SPADES, Rank.ACE),
    card(Suit.CLUBS, Rank.NINE),
    card(Suit.DIAMONDS, Rank.NINE),
  ];
  const twoSuitCombos = detectCombos(twoSuitHand, TrumpType.CLUBS, true, false);
  assert.equal(twoSuitCombos.length, 2);
  assert.equal(
    twoSuitCombos.reduce((s, c) => s + c.points, 0),
    40
  );
});

test('compareCombinations and calculateRoundScore break ties by rank -> trump -> first turn and award all winning combos plus Blot', () => {
  const playerTwoTerzes = detectCombos(
    [
      card(Suit.CLUBS, Rank.NINE),
      card(Suit.CLUBS, Rank.TEN),
      card(Suit.CLUBS, Rank.JACK),
      card(Suit.DIAMONDS, Rank.TEN),
      card(Suit.DIAMONDS, Rank.JACK),
      card(Suit.DIAMONDS, Rank.QUEEN),
    ],
    TrumpType.HEARTS
  );
  const aiOneTerz = detectCombos(
    [
      card(Suit.SPADES, Rank.TEN),
      card(Suit.SPADES, Rank.JACK),
      card(Suit.SPADES, Rank.QUEEN),
    ],
    TrumpType.HEARTS
  );

  // Both strongest are Terz to Queen (non-trump) -> first turn decides
  const playerStrongest = playerTwoTerzes.find((c) => c.highRank === Rank.QUEEN)!;
  assert.ok(
    compareCombinations(playerStrongest, aiOneTerz[0], TrumpType.HEARTS, true) > 0
  );
  assert.ok(
    compareCombinations(playerStrongest, aiOneTerz[0], TrumpType.HEARTS, false) < 0
  );

  const tricks = [
    { player: card(Suit.CLUBS, Rank.ACE), ai: card(Suit.SPADES, Rank.NINE), winner: 'player' as const },
    { player: card(Suit.CLUBS, Rank.TEN), ai: card(Suit.SPADES, Rank.JACK), winner: 'player' as const },
    { player: card(Suit.CLUBS, Rank.KING), ai: card(Suit.SPADES, Rank.QUEEN), winner: 'player' as const },
    { player: card(Suit.CLUBS, Rank.QUEEN), ai: card(Suit.SPADES, Rank.KING), winner: 'player' as const },
    { player: card(Suit.DIAMONDS, Rank.ACE), ai: card(Suit.HEARTS, Rank.NINE), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.TEN), ai: card(Suit.HEARTS, Rank.TEN), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.KING), ai: card(Suit.HEARTS, Rank.KING), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.QUEEN), ai: card(Suit.HEARTS, Rank.ACE), winner: 'ai' as const },
  ];

  // Player leads first -> Player wins BOTH Terzes (40), AI still gets Blot (20)
  const scoreRes = calculateRoundScore(
    tricks,
    TrumpType.HEARTS,
    'player',
    playerTwoTerzes,
    aiOneTerz,
    'ai',
    { player: false, ai: true },
    false,
    'player'
  );
  assert.equal(
    scoreRes.player.originalCombos.reduce((s, c) => s + c.points, 0),
    40
  );
  assert.equal(
    scoreRes.ai.originalCombos.reduce((s, c) => s + c.points, 0),
    20
  );
});

test('resolveTrick gives trump priority and higher trump rank priority', () => {
  const trumpLead = card(Suit.HEARTS, Rank.ACE);
  const trumpJack = card(Suit.HEARTS, Rank.JACK);
  assert.equal(
    resolveTrick(trumpLead, trumpJack, TrumpType.HEARTS, Suit.HEARTS),
    'ai'
  );
});

test('calculateRoundScore enforces 162 points, Blot +20, and Bait transfer', () => {
  // Construct 8 simple tricks where AI wins all 8 tricks
  const tricks = [
    { player: card(Suit.CLUBS, Rank.NINE), ai: card(Suit.HEARTS, Rank.JACK), winner: 'ai' as const },
    { player: card(Suit.CLUBS, Rank.JACK), ai: card(Suit.HEARTS, Rank.NINE), winner: 'ai' as const },
    { player: card(Suit.CLUBS, Rank.QUEEN), ai: card(Suit.HEARTS, Rank.ACE), winner: 'ai' as const },
    { player: card(Suit.CLUBS, Rank.KING), ai: card(Suit.HEARTS, Rank.TEN), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.NINE), ai: card(Suit.HEARTS, Rank.KING), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.JACK), ai: card(Suit.HEARTS, Rank.QUEEN), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.QUEEN), ai: card(Suit.SPADES, Rank.ACE), winner: 'ai' as const },
    { player: card(Suit.DIAMONDS, Rank.KING), ai: card(Suit.SPADES, Rank.TEN), winner: 'ai' as const },
  ];

  // Player was bidder and won 0 tricks -> Bait!
  const result = calculateRoundScore(
    tricks,
    TrumpType.HEARTS,
    'player',
    [],
    [],
    'ai',
    { player: false, ai: true },
    false
  );

  assert.equal(result.isBait, true);
  assert.equal(result.player.total, 0);
  // 162 (including remainder + 10 last trick) + 21 (Capot) + 20 (Blot)
  assert.equal(result.ai.total, 162 + 21 + 20);
});

test('sanitizeComboList preserves ownerUid binding and retains multi-Terz points sum', () => {
  const combos = detectCombos(
    [
      card(Suit.CLUBS, Rank.NINE),
      card(Suit.CLUBS, Rank.TEN),
      card(Suit.CLUBS, Rank.JACK),
      card(Suit.DIAMONDS, Rank.TEN),
      card(Suit.DIAMONDS, Rank.JACK),
      card(Suit.DIAMONDS, Rank.QUEEN),
    ],
    TrumpType.HEARTS
  );
  const sanitized = sanitizeComboList(combos, 'host-uid-123');
  assert.equal(sanitized.length, 2);
  assert.ok(sanitized.every((c) => c.ownerUid === 'host-uid-123'));
  assert.equal(sanitized.reduce((sum, c) => sum + c.points, 0), 40);
});
