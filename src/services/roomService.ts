import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  serverTimestamp,
  Unsubscribe,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import { Card, Combination, Rank, Suit, TrumpType } from '../types';
import {
  createDeck,
  calculateRoundScore,
  compareCombinations,
  getStrongestCombo,
  resolveTrick,
} from '../logic/gameLogic';
import { getCardValue } from '../constants';
import {
  CreateRoomDebugFields,
  OnlineRoomDoc,
  UserProfile,
  SHORT_ID_PATTERN,
  buildInitialOnlineRoomPayload,
  deriveShortIdFromUid,
  generateRoomCode,
  getTimestampMillis,
  isValidOnlineRoomShape,
  isWaitingRoomActive,
  sanitizeCard,
  sanitizeComboList,
  sanitizeNickname,
  sanitizeRoomCode,
  validateCreateRoomPayload,
} from '../utils/firestorePayloads';

export type RoomRole = 'host' | 'guest';

export class RoomActionError extends Error {}

const SUIT_ORDER: Record<Suit, number> = {
  [Suit.HEARTS]: 0,
  [Suit.DIAMONDS]: 1,
  [Suit.CLUBS]: 2,
  [Suit.SPADES]: 3,
};

const RANK_ORDER: Record<Rank, number> = {
  [Rank.NINE]: 0,
  [Rank.TEN]: 1,
  [Rank.JACK]: 2,
  [Rank.QUEEN]: 3,
  [Rank.KING]: 4,
  [Rank.ACE]: 5,
};

const sortCards = (hand: Card[]) =>
  [...hand].sort((a, b) => {
    if (SUIT_ORDER[a.suit] !== SUIT_ORDER[b.suit]) {
      return SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit];
    }
    return RANK_ORDER[a.rank] - RANK_ORDER[b.rank];
  });

const getPaperScore = (points: number) => {
  const base = Math.floor(points / 10);
  const remainder = points % 10;
  return remainder >= 6 ? base + 1 : base;
};

export interface CreateRoomOptions {
  gameLimit: number;
  betAmount: number;
  allowHighCombos: boolean;
  allCombinationsDisabled: boolean;
  turnTimeLimit: number;
}

const requireAuthenticatedUser = async (actionLabel: string) => {
  if (typeof auth.authStateReady === 'function') {
    await auth.authStateReady();
  }

  let currentUser = auth.currentUser;

  if (!currentUser) {
    throw new RoomActionError(`Войдите через Google, чтобы ${actionLabel}`);
  }

  await currentUser.reload();
  currentUser = auth.currentUser;

  if (!currentUser) {
    throw new RoomActionError('Сессия пользователя потеряна');
  }

  if (!currentUser.emailVerified) {
    throw new RoomActionError(`Подтвердите email, чтобы ${actionLabel}`);
  }

  const tokenResult = await currentUser.getIdTokenResult(true);

  console.log('[Auth diagnostics]', {
    uid: currentUser.uid,
    emailVerified: currentUser.emailVerified,
    tokenEmailVerified: tokenResult.claims.email_verified,
    authTime: tokenResult.authTime,
    issuedAtTime: tokenResult.issuedAtTime,
  });

  if (tokenResult.claims.email_verified !== true) {
    throw new RoomActionError(
      'Firebase ID Token не содержит подтверждения email. Перезайдите в аккаунт.'
    );
  }

  return currentUser;
};

export interface CreateRoomResult {
  roomCode: string;
  room: OnlineRoomDoc;
}

export const createOnlineRoom = async (
  host: UserProfile,
  options: CreateRoomOptions
): Promise<CreateRoomResult> => {
  const currentUser = await requireAuthenticatedUser('создать стол');
  const activeUid = currentUser.uid;
  const roomCode = sanitizeRoomCode(generateRoomCode());
  const path = `rooms/${roomCode}`;
  const ref = doc(db, 'rooms', roomCode);

  const docData: OnlineRoomDoc = buildInitialOnlineRoomPayload({
    roomCode,
    hostUid: activeUid,
    hostNickname: host.nickname,
    hostShortId: host.shortId,
    gameLimit: options.gameLimit,
    betAmount: options.betAmount,
    allowHighCombos: options.allowHighCombos,
    allCombinationsDisabled: options.allCombinationsDisabled,
    turnTimeLimit: options.turnTimeLimit,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const expectedProjectId = firebaseConfig.projectId;
  const expectedDatabaseId = firebaseConfig.firestoreDatabaseId;
  const clientProjectId = db.app.options.projectId || '';
  const internalDb = db as unknown as {
    _databaseId?: { projectId?: string; database?: string };
  };
  const clientDatabaseId = internalDb._databaseId?.database || '';
  const internalProjectId = internalDb._databaseId?.projectId || clientProjectId;
  const projectMatches =
    clientProjectId === expectedProjectId && internalProjectId === expectedProjectId;
  const databaseMatches = clientDatabaseId === expectedDatabaseId;

  const docKeys = Object.keys(docData);
  const nestedKeys = {
    config: Object.keys(docData.config),
    round: Object.keys(docData.round),
    scores: Object.keys(docData.scores),
    board: Object.keys(docData.board),
    combos: Object.keys(docData.combos),
    flags: Object.keys(docData.flags),
  };
  const ruleViolations = validateCreateRoomPayload(docData, roomCode, activeUid);

  const inspectTimestampField = (val: unknown) => {
    const rec =
      typeof val === 'object' && val !== null
        ? (val as { _methodName?: unknown; isEqual?: (other: unknown) => boolean; constructor?: { name?: string } })
        : null;
    const refSentinel = serverTimestamp();
    let matchesSentinel = false;
    try {
      matchesSentinel = typeof rec?.isEqual === 'function' ? Boolean(rec.isEqual(refSentinel)) : false;
    } catch {
      matchesSentinel = false;
    }
    return {
      valueType: typeof val,
      constructorName: rec?.constructor?.name || typeof val,
      methodName: typeof rec?._methodName === 'string' ? rec._methodName : null,
      matchesServerTimestampSentinel: matchesSentinel,
    };
  };

  const createdAtMeta = inspectTimestampField(docData.createdAt);
  const updatedAtMeta = inspectTimestampField(docData.updatedAt);

  if (!createdAtMeta.matchesServerTimestampSentinel) {
    ruleViolations.push('createdAt is not serverTimestamp() sentinel');
  }
  if (!updatedAtMeta.matchesServerTimestampSentinel) {
    ruleViolations.push('updatedAt is not serverTimestamp() sentinel');
  }

  console.log('[createOnlineRoom] step 1/1 (only operation): setDoc', path, {
    expectedProjectId,
    expectedDatabaseId,
    projectId: clientProjectId,
    databaseId: clientDatabaseId,
    projectMatches,
    databaseMatches,
    internalDatabaseId: internalDb._databaseId ?? null,
    authUid: auth.currentUser?.uid ?? null,
    emailVerified: auth.currentUser?.emailVerified ?? null,
    path,
    createdAtMeta,
    updatedAtMeta,
    docKeys,
    nestedKeys,
    ruleViolations,
  });
  console.log('[createOnlineRoom] docData (exact setDoc payload):', docData);

  try {
    await setDoc(ref, docData);
    const nowMs = Date.now();
    return {
      roomCode,
      room: {
        ...docData,
        createdAt: nowMs,
        updatedAt: nowMs,
      },
    };
  } catch (error) {
    const errObj =
      typeof error === 'object' && error !== null
        ? (error as {
            code?: unknown;
            name?: unknown;
            message?: unknown;
            stack?: unknown;
            customData?: unknown;
          })
        : null;
    const rawErrorCode = typeof errObj?.code === 'string' ? errObj.code : null;
    const rawErrorName = typeof errObj?.name === 'string' ? errObj.name : null;
    const rawErrorMessage =
      typeof errObj?.message === 'string' ? errObj.message : String(error);
    const rawErrorStack = typeof errObj?.stack === 'string' ? errObj.stack : null;

    let diagnosticCategory: CreateRoomDebugFields['diagnosticCategory'] = 'FIRESTORE_WRITE_ERROR';
    let diagnosticMessage = `Ошибка Firestore (${rawErrorCode || 'unknown'}): ${rawErrorMessage}`;

    if (!projectMatches || !databaseMatches) {
      diagnosticCategory = 'PROJECT_OR_DATABASE_MISMATCH';
      diagnosticMessage = `Ожидались project=${expectedProjectId}, db=${expectedDatabaseId}; фактически project=${internalProjectId || 'none'}, db=${clientDatabaseId || '(default)/none'}`;
    } else if (ruleViolations.length > 0) {
      diagnosticCategory = 'PAYLOAD_VALIDATION_ERROR';
      diagnosticMessage = `Нарушения структуры payload: ${ruleViolations.join('; ')}`;
    } else if (
      rawErrorCode === 'permission-denied' ||
      rawErrorMessage.toLowerCase().includes('permission')
    ) {
      diagnosticCategory = 'SERVER_RULES_PERMISSION_DENIED';
      diagnosticMessage = `Клиентский payload (17 полей + serverTimestamp) и проект/база (${clientProjectId} / ${clientDatabaseId}) валидны; отказ получен от серверных Security Rules базы "${clientDatabaseId}"`;
    }

    console.error('[createOnlineRoom] raw Firestore error object:', {
      diagnosticCategory,
      diagnosticMessage,
      code: rawErrorCode,
      name: rawErrorName,
      message: rawErrorMessage,
      stack: rawErrorStack,
      customData: errObj?.customData ?? null,
      rawError: error,
    });

    const debugFields: CreateRoomDebugFields = {
      diagnosticCategory,
      diagnosticMessage,
      failedStep: `setDoc(${path}) [no writeBatch, no hands write, no users update]`,
      targetPath: path,
      expectedProjectId,
      expectedDatabaseId,
      projectId: clientProjectId,
      databaseId: clientDatabaseId,
      roomCode,
      authUid: activeUid,
      emailVerified: currentUser.emailVerified,
      tokenEmailVerified: true,
      hostUid: docData.hostUid,
      hostShortId: docData.hostShortId,
      hostName: docData.hostName,
      guestUid: docData.guestUid,
      guestName: docData.guestName,
      guestShortId: docData.guestShortId,
      status: docData.status,
      winnerUid: docData.winnerUid,
      createdAtMeta,
      updatedAtMeta,
      rawErrorCode,
      rawErrorName,
      rawErrorMessage,
      rawErrorStack,
      docKeys,
      nestedKeys,
      config: docData.config,
      round: docData.round,
      scores: docData.scores,
      board: docData.board,
      combos: docData.combos,
      flags: docData.flags,
      ruleViolations,
    };
    console.error('[createOnlineRoom] failed at step:', debugFields.failedStep, debugFields);
    try {
      handleFirestoreError(error, OperationType.CREATE, path);
    } catch (wrappedErr) {
      if (wrappedErr instanceof Error) {
        try {
          const parsed = JSON.parse(wrappedErr.message) as Record<string, unknown>;
          parsed.diagnosticCategory = diagnosticCategory;
          parsed.diagnosticDetail = diagnosticMessage;
          wrappedErr.message = JSON.stringify(parsed);
        } catch {
          // Keep original wrappedErr.message if not JSON.
        }
        (wrappedErr as Error & { roomDebug?: CreateRoomDebugFields }).roomDebug = debugFields;
      }
      throw wrappedErr;
    }
  }
};

export const joinOnlineRoom = async (
  rawCode: string,
  guest: UserProfile
): Promise<string> => {
  const roomCode = sanitizeRoomCode(rawCode);
  if (roomCode.length < 4) {
    throw new RoomActionError('Введите корректный код стола (минимум 4 символа)');
  }
  const path = `rooms/${roomCode}`;
  const ref = doc(db, 'rooms', roomCode);
  const currentUser = await requireAuthenticatedUser('подключиться к столу');
  const activeUid = currentUser.uid;
  const safeShortId = SHORT_ID_PATTERN.test(guest.shortId || '')
    ? guest.shortId
    : deriveShortIdFromUid(activeUid);

  let debugSnapshot: Record<string, unknown> = {
    projectId: db.app.options.projectId || '',
    databaseId:
      (db as unknown as { _databaseId?: { database?: string } })._databaseId?.database || '',
    roomCode,
    authUid: activeUid,
    emailVerified: currentUser.emailVerified,
    guestName: sanitizeNickname(guest.nickname) || 'Игрок 2',
    guestShortId: safeShortId,
  };

  try {
    await runTransaction(db, async (tx) => {
      let snap;
      try {
        snap = await tx.get(ref);
      } catch (readError) {
        handleFirestoreError(readError, OperationType.GET, path);
      }

      if (!snap.exists()) {
        throw new RoomActionError('Стол с таким кодом не найден');
      }

      const raw = snap.data();
      if (!isValidOnlineRoomShape(raw)) {
        throw new RoomActionError('Этот стол устарел и больше недоступен');
      }
      const room = raw;
      debugSnapshot = {
        ...debugSnapshot,
        existingStatus: room.status,
        existingHostUid: room.hostUid,
        existingGuestUid: room.guestUid,
        existingUpdatedAtMs: getTimestampMillis(room.updatedAt),
        isSameUserAsHost: room.hostUid === activeUid,
      };
      if (room.hostUid === activeUid || room.guestUid === activeUid) {
        if (room.status === 'finished') {
          throw new RoomActionError('Эта игра уже завершена');
        }
        return;
      }

      if (room.status === 'finished') {
        throw new RoomActionError('Этот стол уже закрыт');
      }

      if (room.status !== 'waiting' || room.guestUid !== '') {
        throw new RoomActionError('К этому столу уже подключился другой игрок');
      }

      if (!isWaitingRoomActive(room)) {
        throw new RoomActionError('Создатель стола сейчас не в сети — стол деактивирован');
      }

      tx.update(ref, {
        guestUid: activeUid,
        guestName: sanitizeNickname(guest.nickname) || 'Игрок 2',
        guestShortId: safeShortId,
        status: 'playing',
        updatedAt: serverTimestamp(),
      });
    });
    return roomCode;
  } catch (error) {
    if (error instanceof RoomActionError) {
      throw error;
    }
    if (error instanceof Error) {
      try {
        const parsed = JSON.parse(error.message) as { operationType?: string };
        if (parsed.operationType) {
          (error as Error & { roomDebug?: unknown }).roomDebug = debugSnapshot;
          throw error;
        }
      } catch (parseErr) {
        if (parseErr === error) throw error;
      }
    }
    try {
      handleFirestoreError(error, OperationType.UPDATE, path);
    } catch (wrappedErr) {
      if (wrappedErr instanceof Error) {
        (wrappedErr as Error & { roomDebug?: unknown }).roomDebug = debugSnapshot;
      }
      throw wrappedErr;
    }
  }
};

export const cancelWaitingOnlineRoom = async (
  rawCode: string,
  callerUid?: string
): Promise<void> => {
  const activeUid = auth.currentUser?.uid || callerUid;
  const roomCode = sanitizeRoomCode(rawCode);
  if (!activeUid || !roomCode) return;

  const path = `rooms/${roomCode}`;
  const ref = doc(db, 'rooms', roomCode);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      if (live.status === 'finished') return;
      if (live.hostUid !== activeUid && live.guestUid !== activeUid) return;

      if (live.status === 'waiting') {
        if (live.hostUid !== activeUid) return;
        tx.delete(ref);
      } else if (live.status === 'playing' && isValidOnlineRoomShape(live)) {
        const winnerUid =
          activeUid === live.hostUid
            ? live.guestUid || live.hostUid
            : live.hostUid;
        tx.update(ref, {
          status: 'finished',
          winnerUid,
          round: {
            ...live.round,
            phase: 'GAME_OVER',
          },
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
};

export const touchWaitingRoomHeartbeat = async (
  rawCode: string,
  hostUid?: string
): Promise<void> => {
  const activeUid = auth.currentUser?.uid || hostUid;
  const roomCode = sanitizeRoomCode(rawCode);
  if (!activeUid || !roomCode) return;
  try {
    await updateDoc(doc(db, 'rooms', roomCode), {
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Ignore transient race if guest just joined (status became playing) or room was deleted.
  }
};

export interface RoomSnapshotMeta {
  fromCache: boolean;
  hasPendingWrites: boolean;
}

export const subscribeOnlineRoom = (
  rawCode: string,
  onData: (room: OnlineRoomDoc | null, meta?: RoomSnapshotMeta) => void,
  onError?: (error: unknown) => void
): Unsubscribe => {
  const roomCode = sanitizeRoomCode(rawCode);
  const path = `rooms/${roomCode}`;
  const ref = doc(db, 'rooms', roomCode);
  return onSnapshot(
    ref,
    (snap) => {
      const meta: RoomSnapshotMeta = {
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
      };
      if (!snap.exists()) {
        onData(null, meta);
        return;
      }
      const data = snap.data();
      if (!isValidOnlineRoomShape(data)) {
        console.error('[subscribeOnlineRoom] invalid room document shape:', path, data);
        if (onError) {
          onError(new RoomActionError('Некорректный формат данных стола в Firestore.'));
          return;
        }
        onData(null, meta);
        return;
      }
      onData(data, meta);
    },
    (error) => {
      console.error('[subscribeOnlineRoom] onSnapshot error:', path, error);
      if (onError) {
        onError(error);
        return;
      }
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
};

export const subscribeWaitingOnlineRooms = (
  onData: (rooms: OnlineRoomDoc[]) => void,
  onError?: (error: unknown) => void
): Unsubscribe => {
  const path = 'rooms';
  const q = query(
    collection(db, 'rooms'),
    where('status', '==', 'waiting'),
    limit(25)
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs
        .map((d) => d.data())
        .filter(isValidOnlineRoomShape);
      list.sort((a, b) => {
        const ta = getTimestampMillis(a.createdAt) ?? Date.now();
        const tb = getTimestampMillis(b.createdAt) ?? Date.now();
        return tb - ta;
      });
      onData(list);
    },
    (error) => {
      console.error('[subscribeWaitingOnlineRooms] onSnapshot error:', error);
      if (onError) {
        onError(error);
        return;
      }
      handleFirestoreError(error, OperationType.LIST, path);
    }
  );
};

export const subscribeMyOnlineHand = (
  rawCode: string,
  uid: string,
  onData: (cards: Card[]) => void,
  onError?: (error: unknown) => void
): Unsubscribe => {
  const roomCode = sanitizeRoomCode(rawCode);
  const path = `rooms/${roomCode}/hands/${uid}`;
  const ref = doc(db, 'rooms', roomCode, 'hands', uid);
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        onData([]);
        return;
      }
      const data = snap.data() as { cards?: Card[] };
      onData(sortCards(data.cards || []));
    },
    (error) => {
      if (onError) {
        onError(error);
        return;
      }
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
};

const withTimeout = <T>(promise: Promise<T>, timeoutMessage: string, ms = 12_000): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new RoomActionError(timeoutMessage));
      }, ms);
    }),
  ]);

const buildRoomWriteDebug = (
  failedStep: string,
  targetPath: string,
  room: OnlineRoomDoc,
  error: unknown
) => {
  const internalDb = db as unknown as {
    _databaseId?: { projectId?: string; database?: string };
  };
  const expectedProjectId = firebaseConfig.projectId;
  const expectedDatabaseId = firebaseConfig.firestoreDatabaseId;
  const projectId = db.app.options.projectId || '';
  const databaseId = internalDb._databaseId?.database || '';
  const errObj =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : null;

  return {
    failedStep,
    targetPath,
    expectedProjectId,
    expectedDatabaseId,
    projectId,
    databaseId,
    projectMatches: projectId === expectedProjectId,
    databaseMatches: databaseId === expectedDatabaseId,
    roomCode: room.roomCode,
    authUid: auth.currentUser?.uid ?? null,
    emailVerified: auth.currentUser?.emailVerified ?? null,
    hostUid: room.hostUid,
    guestUid: room.guestUid,
    status: room.status,
    roundNumber: room.round.roundNumber,
    rawErrorCode: typeof errObj?.code === 'string' ? errObj.code : null,
    rawErrorMessage:
      typeof errObj?.message === 'string' ? errObj.message : String(error),
  };
};

const rethrowWithRoomWriteDebug = (
  error: unknown,
  opType: OperationType,
  failedStep: string,
  targetPath: string,
  room: OnlineRoomDoc
): never => {
  const debugInfo = buildRoomWriteDebug(failedStep, targetPath, room, error);
  console.error(`[${failedStep}] failed at ${targetPath}:`, debugInfo);
  if (error instanceof RoomActionError) {
    (error as Error & { roomDebug?: unknown }).roomDebug = debugInfo;
    throw error;
  }
  try {
    handleFirestoreError(error, opType, targetPath);
  } catch (wrappedErr) {
    if (wrappedErr instanceof Error) {
      (wrappedErr as Error & { roomDebug?: unknown }).roomDebug = debugInfo;
    }
    throw wrappedErr;
  }
};

export const dealOnlineRound = async (
  room: OnlineRoomDoc,
  isNewGame: boolean
): Promise<void> => {
  if (!room.guestUid || room.status === 'finished') return;
  const roomPath = `rooms/${room.roomCode}`;
  const handsPath = `rooms/${room.roomCode}/hands/${room.hostUid}|${room.guestUid}`;

  const currentUser = await requireAuthenticatedUser('раздать карты');
  if (currentUser.uid !== room.hostUid) {
    const err = new RoomActionError(
      `Раздать карты может только создатель стола (${room.hostUid}), сейчас выполнен вход как ${currentUser.uid}.`
    );
    (err as Error & { roomDebug?: unknown }).roomDebug = buildRoomWriteDebug(
      'dealOnlineRound:verifyHost',
      roomPath,
      room,
      err
    );
    throw err;
  }

  const roomRef = doc(db, 'rooms', room.roomCode);
  const hostHandRef = doc(db, 'rooms', room.roomCode, 'hands', room.hostUid);
  const guestHandRef = doc(db, 'rooms', room.roomCode, 'hands', room.guestUid);

  const deck = createDeck().map(sanitizeCard);
  const hostHand = sortCards(deck.slice(0, 5));
  const guestHand = sortCards(deck.slice(5, 10));
  const offeredCard = deck[10];
  const remaining = deck.slice(11);

  const nextDealer: RoomRole = room.round.dealerRole === 'host' ? 'guest' : 'host';
  const nextTurn: RoomRole = nextDealer === 'host' ? 'guest' : 'host';

  // Step 1: Write both player hands without mutating rooms/{roomCode} in the same batch,
  // avoiding any same-batch get(parent) + update(parent) conflict in Enterprise Firestore.
  const handsBatch = writeBatch(db);
  handsBatch.set(hostHandRef, {
    uid: room.hostUid,
    roomId: room.roomCode,
    cards: hostHand,
    updatedAt: serverTimestamp(),
  });
  handsBatch.set(guestHandRef, {
    uid: room.guestUid,
    roomId: room.roomCode,
    cards: guestHand,
    updatedAt: serverTimestamp(),
  });

  try {
    await withTimeout(
      handsBatch.commit(),
      'Превышено время ожидания записи карт игроков в Firestore.'
    );
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.WRITE,
      'dealOnlineRound:handsBatch',
      handsPath,
      room
    );
  }

  // Step 2: Publish round state on the room document after hands are persisted.
  try {
    await withTimeout(
      updateDoc(roomRef, {
        round: {
          roundNumber: isNewGame ? 1 : room.round.roundNumber + 1,
          dealerRole: nextDealer,
          turnRole: nextTurn,
          phase: 'OFFERING_TRUMP',
          trump: '',
          bidderRole: '',
          lastWinnerRole: '',
          pendingExtraDrawRole: '',
        },
        scores: {
          hostScore: isNewGame ? 0 : room.scores.hostScore,
          guestScore: isNewGame ? 0 : room.scores.guestScore,
          hostRoundScore: 0,
          guestRoundScore: 0,
          hostCardCount: 5,
          guestCardCount: 5,
        },
        board: {
          offeredCard,
          deck: remaining,
          trickHostCard: null,
          trickGuestCard: null,
          playedCards: [],
          roundBreakdown: null,
        },
        combos: {
          hostAnnounced: [],
          guestAnnounced: [],
          hostDeclared: [],
          guestDeclared: [],
        },
        flags: {
          hostHasShown: false,
          guestHasShown: false,
          hostCanDeclare: true,
          guestCanDeclare: true,
          hostCanShow: true,
          guestCanShow: true,
          hostBlot: false,
          guestBlot: false,
        },
        updatedAt: serverTimestamp(),
      }),
      'Превышено время ожидания обновления состояния стола в Firestore.'
    );
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.UPDATE,
      'dealOnlineRound:updateRoom',
      roomPath,
      room
    );
  }
};

export const onlineTakeTrump = async (
  room: OnlineRoomDoc,
  myRole: RoomRole,
  myUid: string,
  myHand: Card[],
  trump: TrumpType
): Promise<void> => {
  if (!room.board.offeredCard) return;
  const deck = [...room.board.deck];
  const extra = deck.splice(0, 2).map(sanitizeCard);
  const newMyHand = sortCards([
    ...myHand.map(sanitizeCard),
    sanitizeCard(room.board.offeredCard),
    ...extra,
  ]).slice(0, 8);
  const otherRole: RoomRole = myRole === 'host' ? 'guest' : 'host';
  const firstTurn: RoomRole = room.round.dealerRole === 'host' ? 'guest' : 'host';
  const handPath = `rooms/${room.roomCode}/hands/${myUid}`;
  const roomPath = `rooms/${room.roomCode}`;

  try {
    await setDoc(doc(db, 'rooms', room.roomCode, 'hands', myUid), {
      uid: myUid,
      roomId: room.roomCode,
      cards: newMyHand,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.WRITE,
      'onlineTakeTrump:setHand',
      handPath,
      room
    );
  }

  try {
    await updateDoc(doc(db, 'rooms', room.roomCode), {
      round: {
        ...room.round,
        trump,
        bidderRole: myRole,
        phase: 'PLAYING',
        pendingExtraDrawRole: otherRole,
        turnRole: firstTurn,
      },
      scores: {
        ...room.scores,
        ...(myRole === 'host'
          ? { hostCardCount: newMyHand.length }
          : { guestCardCount: newMyHand.length }),
      },
      board: {
        ...room.board,
        deck: deck.map(sanitizeCard),
        offeredCard: null,
      },
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.UPDATE,
      'onlineTakeTrump:updateRoom',
      roomPath,
      room
    );
  }
};

export const onlineDrawExtraCards = async (
  room: OnlineRoomDoc,
  myRole: RoomRole,
  myUid: string,
  myHand: Card[]
): Promise<void> => {
  if (room.round.pendingExtraDrawRole !== myRole) return;
  const deck = [...room.board.deck];
  const extra = deck.splice(0, 3).map(sanitizeCard);
  const newMyHand = sortCards([...myHand.map(sanitizeCard), ...extra]).slice(0, 8);
  const handPath = `rooms/${room.roomCode}/hands/${myUid}`;
  const roomPath = `rooms/${room.roomCode}`;

  try {
    await setDoc(doc(db, 'rooms', room.roomCode, 'hands', myUid), {
      uid: myUid,
      roomId: room.roomCode,
      cards: newMyHand,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.WRITE,
      'onlineDrawExtraCards:setHand',
      handPath,
      room
    );
  }

  try {
    await updateDoc(doc(db, 'rooms', room.roomCode), {
      round: {
        ...room.round,
        pendingExtraDrawRole: '',
      },
      scores: {
        ...room.scores,
        ...(myRole === 'host'
          ? { hostCardCount: newMyHand.length }
          : { guestCardCount: newMyHand.length }),
      },
      board: {
        ...room.board,
        deck: deck.map(sanitizeCard),
      },
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.UPDATE,
      'onlineDrawExtraCards:updateRoom',
      roomPath,
      room
    );
  }
};

export const onlinePassTrump = async (
  room: OnlineRoomDoc,
  myRole: RoomRole
): Promise<void> => {
  if (room.status !== 'playing' || room.round.turnRole !== myRole) return;
  const path = `rooms/${room.roomCode}`;
  const ref = doc(db, 'rooms', room.roomCode);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      if (live.status !== 'playing' || live.round.turnRole !== myRole) return;

      const otherRole: RoomRole = myRole === 'host' ? 'guest' : 'host';
      let nextPhase = live.round.phase;

      if (live.round.phase === 'OFFERING_TRUMP') {
        if (live.round.dealerRole === myRole) {
          if (live.board.offeredCard?.rank === Rank.JACK) return;
          nextPhase = 'SUIT_SELECTION';
        }
      } else if (live.round.phase === 'SUIT_SELECTION') {
        if (live.round.dealerRole === myRole) return;
      } else {
        return;
      }

      tx.update(ref, {
        round: {
          ...live.round,
          turnRole: otherRole,
          phase: nextPhase,
        },
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
};

const COMBO_TIER: Record<Combination['type'], number> = {
  Terz: 1,
  Fifty: 2,
  Hundred: 3,
  Carre: 4,
};

export const onlineAnnounceCombo = async (
  room: OnlineRoomDoc,
  myRole: RoomRole,
  chosenCombos: Combination[]
): Promise<boolean> => {
  if (room.status !== 'playing' || chosenCombos.length === 0) return false;
  const path = `rooms/${room.roomCode}`;
  const ref = doc(db, 'rooms', room.roomCode);

  try {
    let didWrite = false;
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      if (
        live.status !== 'playing' ||
        live.round.phase !== 'PLAYING' ||
        live.board.playedCards.length > 0 ||
        live.round.turnRole !== myRole
      ) {
        return;
      }

      const ownerUid = myRole === 'host' ? live.hostUid : live.guestUid;
      const sanitized = sanitizeComboList(chosenCombos, ownerUid);
      const myStrongest = getStrongestCombo(sanitized);
      if (!myStrongest) return;

      const oppList =
        myRole === 'host' ? live.combos.guestAnnounced : live.combos.hostAnnounced;
      const oppStrongest = getStrongestCombo(oppList);
      if (oppStrongest && COMBO_TIER[myStrongest.type] < COMBO_TIER[oppStrongest.type]) {
        return;
      }

      const clearOpp = Boolean(
        oppStrongest && COMBO_TIER[myStrongest.type] > COMBO_TIER[oppStrongest.type]
      );

      tx.update(ref, {
        combos: {
          ...live.combos,
          ...(myRole === 'host'
            ? {
                hostAnnounced: sanitized,
                ...(clearOpp ? { guestAnnounced: [] } : {}),
              }
            : {
                guestAnnounced: sanitized,
                ...(clearOpp ? { hostAnnounced: [] } : {}),
              }),
        },
        updatedAt: serverTimestamp(),
      });
      didWrite = true;
    });
    return didWrite;
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.UPDATE,
      'onlineAnnounceCombo:updateRoom',
      path,
      room
    );
  }
};

export const onlineShowCombos = async (
  room: OnlineRoomDoc,
  myRole: RoomRole,
  myCombos: Combination[]
): Promise<{ shown: boolean; lostToOpponent: boolean; totalPoints: number }> => {
  if (room.status !== 'playing' || myCombos.length === 0) {
    return { shown: false, lostToOpponent: false, totalPoints: 0 };
  }
  const path = `rooms/${room.roomCode}`;
  const ref = doc(db, 'rooms', room.roomCode);

  try {
    let result = { shown: false, lostToOpponent: false, totalPoints: 0 };
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      const alreadyShown =
        myRole === 'host' ? live.flags.hostHasShown : live.flags.guestHasShown;
      const liveAnnounced =
        myRole === 'host' ? live.combos.hostAnnounced : live.combos.guestAnnounced;

      // Strict 2-step rule: "Сказать" happens on trick 1 (playedCards.length === 0);
      // "ПОКАЗАТЬ" opens only on trick 2 (playedCards.length === 1) for previously announced combos.
      if (
        live.status !== 'playing' ||
        live.round.phase !== 'PLAYING' ||
        live.board.playedCards.length !== 1 ||
        live.round.turnRole !== myRole ||
        alreadyShown ||
        liveAnnounced.length === 0
      ) {
        return;
      }

      const ownerUid = myRole === 'host' ? live.hostUid : live.guestUid;
      const sanitized = sanitizeComboList(liveAnnounced, ownerUid);
      const myStrongest = getStrongestCombo(sanitized);
      if (!myStrongest) return;
      const totalPoints = sanitized.reduce((s, c) => s + c.points, 0);

      const oppDeclared =
        myRole === 'host' ? live.combos.guestDeclared : live.combos.hostDeclared;
      const oppDeclaredPoints = oppDeclared.reduce((sum, c) => sum + c.points, 0);
      const oppPool = [
        ...oppDeclared,
        ...(myRole === 'host' ? live.combos.guestAnnounced : live.combos.hostAnnounced),
      ];
      const oppStrongest = getStrongestCombo(oppPool);
      const trump = (live.round.trump || null) as TrumpType | null;
      const firstRole: RoomRole = live.round.dealerRole === 'host' ? 'guest' : 'host';
      const winsComparison =
        !oppStrongest ||
        compareCombinations(myStrongest, oppStrongest, trump, myRole === firstRole) > 0;

      if (!winsComparison) {
        tx.update(ref, {
          combos: {
            ...live.combos,
            ...(myRole === 'host'
              ? { hostAnnounced: [], hostDeclared: [] }
              : { guestAnnounced: [], guestDeclared: [] }),
          },
          flags: {
            ...live.flags,
            ...(myRole === 'host'
              ? { hostHasShown: true, hostCanShow: false, hostCanDeclare: false }
              : { guestHasShown: true, guestCanShow: false, guestCanDeclare: false }),
          },
          updatedAt: serverTimestamp(),
        });
        result = { shown: false, lostToOpponent: true, totalPoints: 0 };
        return;
      }

      tx.update(ref, {
        scores: {
          ...live.scores,
          ...(myRole === 'host'
            ? {
                hostRoundScore: live.scores.hostRoundScore + totalPoints,
                guestRoundScore: Math.max(0, live.scores.guestRoundScore - oppDeclaredPoints),
              }
            : {
                guestRoundScore: live.scores.guestRoundScore + totalPoints,
                hostRoundScore: Math.max(0, live.scores.hostRoundScore - oppDeclaredPoints),
              }),
        },
        combos: {
          ...live.combos,
          ...(myRole === 'host'
            ? {
                hostAnnounced: sanitized,
                hostDeclared: sanitized,
                guestAnnounced: [],
                guestDeclared: [],
              }
            : {
                guestAnnounced: sanitized,
                guestDeclared: sanitized,
                hostAnnounced: [],
                hostDeclared: [],
              }),
        },
        flags: {
          ...live.flags,
          ...(myRole === 'host'
            ? { hostHasShown: true, hostCanShow: false, hostCanDeclare: false }
            : { guestHasShown: true, guestCanShow: false, guestCanDeclare: false }),
        },
        updatedAt: serverTimestamp(),
      });
      result = { shown: true, lostToOpponent: false, totalPoints };
    });
    return result;
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.UPDATE,
      'onlineShowCombos:updateRoom',
      path,
      room
    );
  }
};

export const onlinePlayCard = async (
  room: OnlineRoomDoc,
  myRole: RoomRole,
  myUid: string,
  remainingHand: Card[],
  playedCard: Card,
  newBlotDeclared: boolean
): Promise<void> => {
  const otherRole: RoomRole = myRole === 'host' ? 'guest' : 'host';
  const handPath = `rooms/${room.roomCode}/hands/${myUid}`;
  const roomPath = `rooms/${room.roomCode}`;

  try {
    await setDoc(doc(db, 'rooms', room.roomCode, 'hands', myUid), {
      uid: myUid,
      roomId: room.roomCode,
      cards: remainingHand.map(sanitizeCard),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.WRITE,
      'onlinePlayCard:setHand',
      handPath,
      room
    );
  }

  try {
    const ref = doc(db, 'rooms', room.roomCode);
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      if (live.status !== 'playing' || live.round.turnRole !== myRole) return;

      const oppHasCard =
        myRole === 'host'
          ? Boolean(live.board.trickGuestCard)
          : Boolean(live.board.trickHostCard);
      const trickIndex = live.board.playedCards.length;
      const myHasShown =
        myRole === 'host' ? live.flags.hostHasShown : live.flags.guestHasShown;
      const clearUnshown = trickIndex === 1 && !myHasShown;
      const ownerUid = myRole === 'host' ? live.hostUid : live.guestUid;
      const liveAnnounced =
        myRole === 'host' ? live.combos.hostAnnounced : live.combos.guestAnnounced;

      tx.update(ref, {
        round: {
          ...live.round,
          turnRole: oppHasCard ? myRole : otherRole,
        },
        scores: {
          ...live.scores,
          ...(myRole === 'host'
            ? { hostCardCount: remainingHand.length }
            : { guestCardCount: remainingHand.length }),
        },
        board: {
          ...live.board,
          ...(myRole === 'host'
            ? { trickHostCard: sanitizeCard(playedCard) }
            : { trickGuestCard: sanitizeCard(playedCard) }),
        },
        combos: {
          ...live.combos,
          ...(myRole === 'host'
            ? {
                hostAnnounced: clearUnshown ? [] : sanitizeComboList(liveAnnounced, ownerUid),
              }
            : {
                guestAnnounced: clearUnshown ? [] : sanitizeComboList(liveAnnounced, ownerUid),
              }),
        },
        flags: {
          ...live.flags,
          ...(myRole === 'host'
            ? {
                hostBlot: newBlotDeclared,
                ...(trickIndex === 0 ? { hostCanDeclare: false } : {}),
                ...(clearUnshown ? { hostCanShow: false } : {}),
              }
            : {
                guestBlot: newBlotDeclared,
                ...(trickIndex === 0 ? { guestCanDeclare: false } : {}),
                ...(clearUnshown ? { guestCanShow: false } : {}),
              }),
        },
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    rethrowWithRoomWriteDebug(
      error,
      OperationType.UPDATE,
      'onlinePlayCard:updateRoom',
      roomPath,
      room
    );
  }
};

export const onlineResolveTrick = async (room: OnlineRoomDoc): Promise<void> => {
  if (
    room.status !== 'playing' ||
    !room.board.trickHostCard ||
    !room.board.trickGuestCard ||
    !room.round.trump
  ) {
    return;
  }
  const path = `rooms/${room.roomCode}`;
  const ref = doc(db, 'rooms', room.roomCode);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      if (
        live.status !== 'playing' ||
        !live.board.trickHostCard ||
        !live.board.trickGuestCard ||
        !live.round.trump
      ) {
        return;
      }

      const hostCard = live.board.trickHostCard;
      const guestCard = live.board.trickGuestCard;
      const trump = live.round.trump as TrumpType;
      const firstRole: RoomRole =
        live.round.lastWinnerRole || (live.round.dealerRole === 'host' ? 'guest' : 'host');
      const leadCard = firstRole === 'host' ? hostCard : guestCard;
      const rawWinner = resolveTrick(hostCard, guestCard, trump, leadCard.suit);
      const winnerRole: RoomRole = rawWinner === 'player' ? 'host' : 'guest';

      const newPlayedCards = [
        ...live.board.playedCards,
        {
          host: sanitizeCard(hostCard),
          guest: sanitizeCard(guestCard),
          winnerRole,
        },
      ];

      const isLastTrick = live.scores.hostCardCount === 0 && live.scores.guestCardCount === 0;
      const trickPoints =
        getCardValue(hostCard.rank, hostCard.suit, trump) +
        getCardValue(guestCard.rank, guestCard.suit, trump) +
        (isLastTrick ? 10 : 0);

      let hostRoundScore =
        live.scores.hostRoundScore + (winnerRole === 'host' ? trickPoints : 0);
      let guestRoundScore =
        live.scores.guestRoundScore + (winnerRole === 'guest' ? trickPoints : 0);
      let hostScore = live.scores.hostScore;
      let guestScore = live.scores.guestScore;
      let phase = live.round.phase;
      let status: OnlineRoomDoc['status'] = live.status;
      let winnerUid = live.winnerUid;
      let roundBreakdown = live.board.roundBreakdown;

      if (isLastTrick) {
        const mappedTricks = newPlayedCards.map((t) => ({
          player: t.host,
          ai: t.guest,
          winner: (t.winnerRole === 'host' ? 'player' : 'ai') as 'player' | 'ai',
        }));
        const firstMoverRole: 'player' | 'ai' =
          live.round.dealerRole === 'host' ? 'ai' : 'player';
        const result = calculateRoundScore(
          mappedTricks,
          trump,
          live.round.bidderRole === 'guest' ? 'ai' : 'player',
          live.combos.hostDeclared,
          live.combos.guestDeclared,
          winnerRole === 'host' ? 'player' : 'ai',
          { player: live.flags.hostBlot, ai: live.flags.guestBlot },
          live.config.allCombinationsDisabled,
          firstMoverRole
        );

        if (result.isBait) {
          const totalTricks = result.player.tricks + result.ai.tricks;
          const totalCombosPoints =
            result.player.combos.reduce((sum, c) => sum + c.points, 0) +
            result.ai.combos.reduce((sum, c) => sum + c.points, 0);
          const totalPaper = getPaperScore(totalTricks) + totalCombosPoints / 10;
          if (result.player.total > 0) {
            hostRoundScore = totalPaper;
            guestRoundScore = 0;
          } else {
            hostRoundScore = 0;
            guestRoundScore = totalPaper;
          }
        } else {
          hostRoundScore =
            getPaperScore(result.player.tricks) +
            result.player.combos.reduce((sum, c) => sum + c.points / 10, 0);
          guestRoundScore =
            getPaperScore(result.ai.tricks) +
            result.ai.combos.reduce((sum, c) => sum + c.points / 10, 0);
        }

        hostScore += hostRoundScore;
        guestScore += guestRoundScore;
        const isGameOver =
          hostScore >= live.config.gameLimit || guestScore >= live.config.gameLimit;
        phase = isGameOver ? 'GAME_OVER' : 'RESULT';
        status = isGameOver ? 'finished' : 'playing';
        if (isGameOver) {
          winnerUid = hostScore >= guestScore ? live.hostUid : live.guestUid;
        }
        roundBreakdown = {
          host: { ...result.player, finalPaper: hostRoundScore },
          guest: { ...result.ai, finalPaper: guestRoundScore },
          isBait: result.isBait,
          bidderRole: result.bidder === 'player' ? 'host' : 'guest',
        };
      }

      tx.update(ref, {
        status,
        winnerUid,
        round: {
          ...live.round,
          turnRole: winnerRole,
          lastWinnerRole: winnerRole,
          phase,
        },
        scores: {
          ...live.scores,
          hostRoundScore,
          guestRoundScore,
          hostScore,
          guestScore,
        },
        board: {
          ...live.board,
          playedCards: newPlayedCards,
          trickHostCard: null,
          trickGuestCard: null,
          roundBreakdown,
        },
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
};

export const onlineForfeitRoom = async (
  room: OnlineRoomDoc,
  myRole: RoomRole
): Promise<void> => {
  if (room.status === 'finished') return;
  const path = `rooms/${room.roomCode}`;
  const ref = doc(db, 'rooms', room.roomCode);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return;
      const live = snap.data() as OnlineRoomDoc;
      if (live.status === 'finished') return;

      if (live.status === 'waiting') {
        if (myRole === 'host') {
          tx.update(ref, {
            status: 'finished',
            updatedAt: serverTimestamp(),
          });
        }
        return;
      }

      const winnerUid = myRole === 'host' ? live.guestUid : live.hostUid;
      tx.update(ref, {
        status: 'finished',
        winnerUid: winnerUid || live.hostUid,
        round: {
          ...live.round,
          phase: 'GAME_OVER',
        },
        updatedAt: serverTimestamp(),
      });
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
};
