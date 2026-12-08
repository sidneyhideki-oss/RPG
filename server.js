require("dotenv").config();

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const express = require("express");
const nodemailer = require("nodemailer");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 3000);
const MASTER_PASSWORD = process.env.MASTER_PASSWORD;
const MASTER_EMAIL = process.env.MASTER_EMAIL;
const PUBLIC_DIR = path.join(__dirname, "public");
const DEFAULT_DATA_DIR = process.env.RPG_DATA_DIR
  ? path.resolve(process.env.RPG_DATA_DIR)
  : path.join(__dirname, "data");
const ATTRIBUTE_NAMES = [
  "forca",
  "destreza",
  "constituicao",
  "inteligencia",
  "sabedoria",
  "carisma",
];
const DAMAGE_TYPES = [
  "cortante",
  "perfurante",
  "contundente",
  "fogo",
  "frio",
  "eletrico",
  "veneno",
  "energia",
  "impacto",
];
const MAX_CHAT_MESSAGES = 150;
const MAX_IMAGE_PROMPT_LENGTH = 1000;

if (
  typeof MASTER_PASSWORD !== "string" ||
  MASTER_PASSWORD.length < 12 ||
  MASTER_PASSWORD === "replace-this-with-a-long-random-secret"
) {
  throw new Error(
    "Configure MASTER_PASSWORD com pelo menos 12 caracteres no arquivo .env antes de iniciar.",
  );
}

function newId() {
  return crypto.randomUUID();
}

function randomDie(sides) {
  return crypto.randomInt(1, sides + 1);
}

function cleanText(value, maxLength, fieldName) {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} deve ser um texto.`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new Error(`${fieldName} deve ter no máximo ${maxLength} caracteres.`);
  }
  return text;
}

function publicCharacter(character, username) {
  return {
    userId: character.userId,
    username,
    characterName: character.characterName,
    race: character.race,
    stats: character.stats,
    history: character.history,
    objective: character.objective,
    fruit: character.fruit,
    fruitName: character.fruitName,
    attacks: character.attacks,
    combatStyle: character.combatStyle,
    crewRole: character.crewRole,
    mastery: character.mastery,
  };
}

function createInitialState() {
  return {
    users: [],
    characters: [],
    messages: [],
    images: [],
    meta: { masterEmailSent: false },
  };
}

async function loadState(dataFile) {
  try {
    const raw = await fs.readFile(dataFile, "utf8");
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      !Array.isArray(parsed.users) ||
      !Array.isArray(parsed.characters) ||
      !Array.isArray(parsed.messages) ||
      !Array.isArray(parsed.images) ||
      typeof parsed.meta !== "object"
    ) {
      throw new Error("O arquivo de dados do RPG tem um formato inválido.");
    }
    return parsed;
  } catch (error) {
    if (error.code === "ENOENT") {
      return createInitialState();
    }
    throw error;
  }
}

function createGameServer(options = {}) {
  const port = options.port === undefined ? PORT : options.port;
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const dataFile = path.join(dataDir, "game.json");
  const imageDir = path.join(dataDir, "images");
  const app = express();
  const server = http.createServer(app);
  const io = new Server(server);
  const sessions = new Map();
  const masterAttempts = new Map();
  const requestAttempts = new Map();
  const socketByToken = new Map();
  let state;
  let writeQueue = Promise.resolve();

  function mutate(action) {
    const operation = writeQueue.then(async () => {
      const result = await action();
      await fs.mkdir(dataDir, { recursive: true });
      const temporaryPath = `${dataFile}.${process.pid}.tmp`;
      await fs.writeFile(temporaryPath, JSON.stringify(state, null, 2), "utf8");
      await fs.rename(temporaryPath, dataFile);
      return result;
    });
    writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function getUser(userId) {
    return state.users.find((user) => user.id === userId);
  }

  function getCharacter(userId) {
    return state.characters.find((character) => character.userId === userId);
  }

  function currentPublicCharacters() {
    return state.characters.map((character) => {
      const user = getUser(character.userId);
      return publicCharacter(character, user ? user.username : "Jogador");
    });
  }

  function broadcastBoard() {
    io.emit("board:update", currentPublicCharacters());
  }

  function sendPrivateCharacter(userId, character) {
    for (const [sessionToken, session] of sessions) {
      if (session.userId !== userId) continue;
      for (const socket of socketByToken.get(sessionToken) || []) {
        socket.emit("character:private-update", character);
      }
    }
  }

  function issueSession(user) {
    const token = crypto.randomBytes(32).toString("base64url");
    sessions.set(token, {
      userId: user.id,
      isMaster: false,
      expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    return token;
  }

  function authMiddleware(req, res, next) {
    const authorization = req.get("authorization") || "";
    const match = authorization.match(/^Bearer ([A-Za-z0-9_-]+)$/);
    const session = match && sessions.get(match[1]);
    if (!session || session.expiresAt <= Date.now()) {
      if (match) sessions.delete(match[1]);
      return res.status(401).json({ error: "Sua sessão expirou. Entre novamente." });
    }
    req.sessionToken = match[1];
    req.session = session;
    req.user = getUser(session.userId);
    if (!req.user) {
      sessions.delete(match[1]);
      return res.status(401).json({ error: "Conta não encontrada. Entre novamente." });
    }
    return next();
  }

  function masterMiddleware(req, res, next) {
    if (!req.session.isMaster) {
      return res.status(403).json({ error: "Apenas o mestre pode realizar esta ação." });
    }
    return next();
  }

  function authRateLimit(req, res, next) {
    const key = req.ip;
    const now = Date.now();
    const attempts = (requestAttempts.get(key) || []).filter((time) => now - time < 15 * 60 * 1000);
    if (attempts.length >= 12) {
      requestAttempts.set(key, attempts);
      return res.status(429).json({ error: "Muitas tentativas. Aguarde 15 minutos e tente novamente." });
    }
    attempts.push(now);
    requestAttempts.set(key, attempts);
    return next();
  }

  function handleError(res, error, status = 400) {
    return res.status(status).json({
      error: error instanceof Error ? error.message : "Não foi possível concluir a ação.",
    });
  }

  function findChatMessage(text, user, setupRoll) {
    const command = text.match(/^(?:\/r|\/roll)\s+1d(4|6|20)$/i);
    if (!command) {
      return {
        id: newId(),
        type: "chat",
        userId: user.id,
        username: user.username,
        text,
        createdAt: new Date().toISOString(),
      };
    }

    const sides = Number(command[1]);
    if ((sides === 4 || sides === 6) && setupRoll === null) {
      throw new Error("Gire seu 1D20 inicial antes de usar 1D4 ou 1D6.");
    }
    const result = randomDie(sides);
    return {
      id: newId(),
      type: "roll",
      userId: user.id,
      username: user.username,
      text: `rolou 1D${sides}: ${result}`,
      sides,
      result,
      createdAt: new Date().toISOString(),
    };
  }

  function removePasswordFields(user) {
    return { id: user.id, username: user.username };
  }

  app.disable("x-powered-by");
  app.use(express.json({ limit: "100kb" }));
  app.use(express.static(PUBLIC_DIR));

  app.post("/api/auth/register", authRateLimit, async (req, res) => {
    const { username, password } = req.body || {};
    const normalizedName =
      typeof username === "string" ? username.trim().replace(/\s+/gu, " ") : "";
    const nameLength = Array.from(normalizedName).length;
    if (
      nameLength < 1 ||
      nameLength > 30 ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(normalizedName)
    ) {
      return res.status(400).json({
        error: "O nome de jogador deve ter de 1 a 30 caracteres.",
      });
    }
    if (typeof password !== "string" || password.length < 5 || password.length > 128) {
      return res.status(400).json({ error: "A senha deve ter entre 5 e 128 caracteres." });
    }
    if (state.users.some((user) => user.username.toLowerCase() === normalizedName.toLowerCase())) {
      return res.status(409).json({ error: "Esse nome de jogador já está em uso." });
    }

    try {
      const user = await mutate(() => {
        if (state.users.some((candidate) => candidate.username.toLowerCase() === normalizedName.toLowerCase())) {
          const error = new Error("Esse nome de jogador já está em uso.");
          error.status = 409;
          throw error;
        }
        const salt = crypto.randomBytes(16).toString("hex");
        const passwordHash = crypto.scryptSync(password, salt, 64).toString("hex");
        const newUser = {
          id: newId(),
          username: normalizedName,
          salt,
          passwordHash,
          setupRoll: null,
          statRolls: {},
          createdAt: new Date().toISOString(),
        };
        state.users.push(newUser);
        return newUser;
      });
      const token = issueSession(user);
      return res.status(201).json({
        token,
        user: removePasswordFields(user),
        isMaster: false,
      });
    } catch (error) {
      return handleError(res, error, error.status || 500);
    }
  });

  app.post("/api/auth/login", authRateLimit, (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Informe o nome de jogador e a senha." });
    }
    const user = state.users.find(
      (candidate) => candidate.username.toLowerCase() === username.trim().toLowerCase(),
    );
    if (!user || password.length > 128) {
      return res.status(401).json({ error: "Nome ou senha inválidos." });
    }
    const suppliedHash = crypto.scryptSync(password, user.salt, 64);
    const storedHash = Buffer.from(user.passwordHash, "hex");
    if (storedHash.length !== suppliedHash.length || !crypto.timingSafeEqual(storedHash, suppliedHash)) {
      return res.status(401).json({ error: "Nome ou senha inválidos." });
    }
    const token = issueSession(user);
    return res.json({ token, user: removePasswordFields(user), isMaster: false });
  });

  app.post("/api/auth/logout", authMiddleware, (req, res) => {
    sessions.delete(req.sessionToken);
    masterAttempts.delete(req.user.id);
    const sockets = socketByToken.get(req.sessionToken) || [];
    for (const socket of sockets) {
      socket.emit("auth:expired");
      socket.disconnect(true);
    }
    socketByToken.delete(req.sessionToken);
    return res.json({ ok: true });
  });

  app.post("/api/master/unlock", authMiddleware, authRateLimit, (req, res) => {
    const { password } = req.body || {};
    if (typeof password !== "string" || password.length > 512) {
      return res.status(400).json({ error: "Digite a senha do mestre." });
    }
    const attemptState = masterAttempts.get(req.user.id) || { failures: 0, lockedUntil: 0 };
    if (attemptState.lockedUntil > Date.now()) {
      const seconds = Math.ceil((attemptState.lockedUntil - Date.now()) / 1000);
      return res.status(429).json({
        error: `A área do mestre está bloqueada por ${seconds} segundos.`,
        lockedOut: true,
      });
    }
    const suppliedPassword = Buffer.from(password);
    const expectedPassword = Buffer.from(MASTER_PASSWORD);
    const matches =
      suppliedPassword.length === expectedPassword.length &&
      crypto.timingSafeEqual(suppliedPassword, expectedPassword);
    if (!matches) {
      attemptState.failures += 1;
      if (attemptState.failures >= 2) {
        attemptState.failures = 0;
        attemptState.lockedUntil = Date.now() + 10 * 60 * 1000;
        masterAttempts.set(req.user.id, attemptState);
        return res.status(403).json({
          error: "Duas tentativas incorretas. Você voltou à área principal; tente novamente em 10 minutos.",
          lockedOut: true,
        });
      }
      masterAttempts.set(req.user.id, attemptState);
      return res.status(401).json({
        error: "Senha incorreta. Resta uma tentativa antes de voltar à área principal.",
        attemptsRemaining: 1,
      });
    }

    req.session.isMaster = true;
    masterAttempts.delete(req.user.id);
    for (const socket of socketByToken.get(req.sessionToken) || []) {
      socket.emit("role:update", { isMaster: true });
    }
    return res.json({ isMaster: true });
  });

  app.get("/api/me", authMiddleware, (req, res) => {
    const character = getCharacter(req.user.id);
    res.json({
      user: removePasswordFields(req.user),
      isMaster: req.session.isMaster,
      setupRoll: req.user.setupRoll,
      statRolls: req.user.statRolls,
      character,
    });
  });

  app.get("/api/characters", authMiddleware, (req, res) => {
    res.json(currentPublicCharacters());
  });

  app.get("/api/chat", authMiddleware, (req, res) => {
    res.json(state.messages.slice(-100));
  });

  app.get("/api/images", authMiddleware, (req, res) => {
    res.json(state.images);
  });

  app.get("/api/media/:filename", async (req, res) => {
    if (!/^[0-9a-f-]{36}\.png$/i.test(req.params.filename)) {
      return res.status(404).end();
    }
    return res.sendFile(path.join(imageDir, req.params.filename), (error) => {
      if (error && !res.headersSent) res.status(error.statusCode || 404).end();
    });
  });

  app.post("/api/setup/d20", authMiddleware, async (req, res) => {
    try {
      const result = await mutate(() => {
        if (req.user.setupRoll !== null) {
          const error = new Error("Seu 1D20 de criação já foi girado e não pode ser repetido.");
          error.status = 409;
          throw error;
        }
        req.user.setupRoll = randomDie(20);
        return req.user.setupRoll;
      });
      return res.json({ result, setupRoll: result });
    } catch (error) {
      return handleError(res, error, error.status || 500);
    }
  });

  app.post("/api/attributes/:attribute/roll", authMiddleware, async (req, res) => {
    const attribute = req.params.attribute;
    if (!ATTRIBUTE_NAMES.includes(attribute)) {
      return res.status(404).json({ error: "Atributo desconhecido." });
    }
    try {
      const result = await mutate(() => {
        if (req.user.setupRoll === null) {
          const error = new Error("Gire seu 1D20 de criação antes da roleta de atributos.");
          error.status = 403;
          throw error;
        }
        if (Object.hasOwn(req.user.statRolls, attribute)) {
          const error = new Error("A roleta desse atributo já foi girada.");
          error.status = 409;
          throw error;
        }
        const value = randomDie(20);
        req.user.statRolls[attribute] = value;
        const character = getCharacter(req.user.id);
        if (character) character.stats[attribute] = value;
        return value;
      });
      broadcastBoard();
      return res.json({ attribute, result });
    } catch (error) {
      return handleError(res, error, error.status || 500);
    }
  });

  app.post("/api/character", authMiddleware, async (req, res) => {
    try {
      const character = await mutate(() => {
        if (req.user.setupRoll === null) {
          const error = new Error("Gire seu 1D20 de criação antes de criar a ficha.");
          error.status = 403;
          throw error;
        }
        if (getCharacter(req.user.id)) {
          const error = new Error("Você já possui uma ficha. Edite a ficha existente.");
          error.status = 409;
          throw error;
        }
        if (ATTRIBUTE_NAMES.some((attribute) => !Object.hasOwn(req.user.statRolls, attribute))) {
          const error = new Error("Gire a roleta de cada um dos seis atributos para criar a ficha.");
          error.status = 403;
          throw error;
        }
        const value = req.body || {};
        const fruit = value.fruit === true;
        const attacks = Array.isArray(value.attacks) ? value.attacks : [];
        if (attacks.length !== 5) throw new Error("A ficha precisa ter exatamente cinco ataques.");
        const newCharacter = {
          userId: req.user.id,
          characterName: cleanText(value.characterName, 50, "Nome do personagem"),
          race: cleanText(value.race, 40, "Raça"),
          stats: { ...req.user.statRolls },
          history: cleanText(value.history, 1500, "História"),
          objective: cleanText(value.objective, 500, "Objetivo"),
          fruit,
          fruitName: fruit ? cleanText(value.fruitName || "", 80, "Nome da fruta") : "",
          attacks: attacks.map((attack, index) => ({
            name: cleanText(attack.name || "", 60, `Ataque ${index + 1}`),
            explanation: cleanText(attack.explanation || "", 300, `Descrição do ataque ${index + 1}`),
            damageType: "não definido",
          })),
          combatStyle: cleanText(value.combatStyle, 80, "Classe/estilo de luta"),
          crewRole: cleanText(value.crewRole, 50, "Função no barco"),
          mastery: { determination: 0, perception: 0 },
          inventory: [],
          gold: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        if (!newCharacter.characterName || !newCharacter.race) {
          throw new Error("Preencha o nome e a raça do personagem.");
        }
        if (fruit && !newCharacter.fruitName) throw new Error("Informe o nome da fruta.");
        state.characters.push(newCharacter);
        return newCharacter;
      });
      broadcastBoard();
      return res.status(201).json({ character });
    } catch (error) {
      return handleError(res, error, error.status || 400);
    }
  });

  app.put("/api/character", authMiddleware, async (req, res) => {
    const character = getCharacter(req.user.id);
    if (!character) return res.status(404).json({ error: "Crie sua ficha antes de editá-la." });
    try {
      await mutate(() => {
        const value = req.body || {};
        const fruit = value.fruit === true;
        const attacks = Array.isArray(value.attacks) ? value.attacks : [];
        if (attacks.length !== 5) throw new Error("A ficha precisa ter exatamente cinco ataques.");
        const updatedCharacter = {
          characterName: cleanText(value.characterName, 50, "Nome do personagem"),
          race: cleanText(value.race, 40, "Raça"),
          history: cleanText(value.history, 1500, "História"),
          objective: cleanText(value.objective, 500, "Objetivo"),
          fruit,
          fruitName: fruit ? cleanText(value.fruitName || "", 80, "Nome da fruta") : "",
          attacks: attacks.map((attack, index) => ({
            name: cleanText(attack.name || "", 60, `Ataque ${index + 1}`),
            explanation: cleanText(attack.explanation || "", 300, `Descrição do ataque ${index + 1}`),
            damageType: character.attacks[index].damageType,
          })),
          combatStyle: cleanText(value.combatStyle, 80, "Classe/estilo de luta"),
          crewRole: cleanText(value.crewRole, 50, "Função no barco"),
          updatedAt: new Date().toISOString(),
        };
        if (!updatedCharacter.characterName || !updatedCharacter.race) throw new Error("Preencha nome e raça.");
        if (fruit && !updatedCharacter.fruitName) throw new Error("Informe o nome da fruta.");
        Object.assign(character, updatedCharacter);
      });
      broadcastBoard();
      return res.json({ character });
    } catch (error) {
      return handleError(res, error);
    }
  });

  app.post("/api/mastery/:kind/roll", authMiddleware, async (req, res) => {
    const kind = req.params.kind;
    if (kind !== "determination" && kind !== "perception") {
      return res.status(404).json({ error: "Tipo de maestria desconhecido." });
    }
    const character = getCharacter(req.user.id);
    if (!character) return res.status(403).json({ error: "Crie sua ficha antes de girar a maestria." });
    try {
      const result = await mutate(() => {
        const value = randomDie(6);
        character.mastery[kind] = value;
        character.updatedAt = new Date().toISOString();
        return value;
      });
      broadcastBoard();
      return res.json({ kind, result });
    } catch (error) {
      return handleError(res, error, 500);
    }
  });

  app.post("/api/attacks/:index/damage-type", authMiddleware, async (req, res) => {
    const index = Number(req.params.index);
    const character = getCharacter(req.user.id);
    if (!character) return res.status(403).json({ error: "Crie sua ficha antes de girar a roleta." });
    if (!Number.isInteger(index) || index < 0 || index >= 5) {
      return res.status(404).json({ error: "Ataque desconhecido." });
    }
    try {
      const damageType = await mutate(() => {
        const result = DAMAGE_TYPES[randomDie(DAMAGE_TYPES.length) - 1];
        character.attacks[index].damageType = result;
        character.updatedAt = new Date().toISOString();
        return result;
      });
      broadcastBoard();
      return res.json({ damageType });
    } catch (error) {
      return handleError(res, error, 500);
    }
  });

  app.post("/api/attacks/:index/roll/:kind", authMiddleware, async (req, res) => {
    const index = Number(req.params.index);
    const kind = req.params.kind;
    const character = getCharacter(req.user.id);
    if (!character) return res.status(403).json({ error: "Crie sua ficha antes de usar um ataque." });
    if (!Number.isInteger(index) || index < 0 || index >= 5 || !["hit", "damage"].includes(kind)) {
      return res.status(404).json({ error: "Ataque ou rolagem desconhecidos." });
    }
    const result = randomDie(20);
    const message = {
      id: newId(),
      type: "roll",
      userId: req.user.id,
      username: req.user.username,
      text: `${kind === "hit" ? "acerto" : "dano"} de ${character.attacks[index].name || `Ataque ${index + 1}`}: ${result}`,
      sides: 20,
      result,
      createdAt: new Date().toISOString(),
    };
    try {
      await mutate(() => {
        state.messages.push(message);
        state.messages = state.messages.slice(-MAX_CHAT_MESSAGES);
      });
      io.emit("chat:new", message);
      return res.json({ result, message });
    } catch (error) {
      return handleError(res, error, 500);
    }
  });

  app.post("/api/chat", authMiddleware, async (req, res) => {
    let text;
    try {
      text = cleanText(req.body && req.body.text, 500, "Mensagem");
      if (!text) throw new Error("Digite uma mensagem.");
      const message = await mutate(() => {
        const entry = findChatMessage(text, req.user, req.user.setupRoll);
        state.messages.push(entry);
        state.messages = state.messages.slice(-MAX_CHAT_MESSAGES);
        return entry;
      });
      io.emit("chat:new", message);
      return res.status(201).json({ message });
    } catch (error) {
      const isLockedDice = error.message && error.message.includes("1D20 inicial");
      return handleError(res, error, error.status || (isLockedDice ? 403 : 400));
    }
  });

  app.get("/api/master/characters", authMiddleware, masterMiddleware, (req, res) => {
    const characters = state.characters.map((character) => ({
      ...character,
      username: getUser(character.userId)?.username || "Jogador",
    }));
    return res.json(characters);
  });

  app.put("/api/master/characters/:userId", authMiddleware, masterMiddleware, async (req, res) => {
    const character = getCharacter(req.params.userId);
    if (!character) return res.status(404).json({ error: "A ficha selecionada não foi encontrada." });
    try {
      await mutate(() => {
        const value = req.body || {};
        const stats = value.stats || {};
        const updatedCharacter = {};
        for (const attribute of ATTRIBUTE_NAMES) {
          const amount = Number(stats[attribute]);
          if (!Number.isInteger(amount) || amount < 0 || amount > 20) {
            throw new Error(`O atributo ${attribute} deve estar entre 0 e 20.`);
          }
          updatedCharacter[attribute] = amount;
        }
        const attacks = Array.isArray(value.attacks) ? value.attacks : [];
        if (attacks.length !== 5) throw new Error("A ficha precisa ter exatamente cinco ataques.");
        const fruit = value.fruit === true;
        const fields = {
          characterName: cleanText(value.characterName, 50, "Nome do personagem"),
          race: cleanText(value.race, 40, "Raça"),
          history: cleanText(value.history, 1500, "História"),
          objective: cleanText(value.objective, 500, "Objetivo"),
          fruit,
          fruitName: fruit ? cleanText(value.fruitName || "", 80, "Nome da fruta") : "",
          attacks: attacks.map((attack, index) => {
          const damageType = cleanText(attack.damageType || "não definido", 24, `Tipo de dano ${index + 1}`);
          if (!DAMAGE_TYPES.includes(damageType) && damageType !== "não definido") {
            throw new Error(`Tipo de dano inválido no ataque ${index + 1}.`);
          }
          return {
            name: cleanText(attack.name || "", 60, `Ataque ${index + 1}`),
            explanation: cleanText(attack.explanation || "", 300, `Descrição do ataque ${index + 1}`),
            damageType,
          };
          }),
          combatStyle: cleanText(value.combatStyle, 80, "Classe/estilo de luta"),
          crewRole: cleanText(value.crewRole, 50, "Função no barco"),
          mastery: {
            determination: Number(value.mastery && value.mastery.determination),
            perception: Number(value.mastery && value.mastery.perception),
          },
        };
        if (Object.values(fields.mastery).some((amount) => !Number.isInteger(amount) || amount < 0 || amount > 6)) {
          throw new Error("Os níveis de maestria devem estar entre 0 e 6.");
        }
        if (!Array.isArray(value.inventory) || value.inventory.length > 100) {
          throw new Error("O inventário deve ser uma lista com até 100 itens.");
        }
        fields.inventory = value.inventory.map((item, index) =>
          cleanText(item, 100, `Item ${index + 1}`),
        ).filter(Boolean);
        const gold = Number(value.gold);
        if (!Number.isSafeInteger(gold) || gold < 0) throw new Error("O ouro deve ser um número inteiro positivo.");
        fields.stats = { ...updatedCharacter };
        fields.gold = gold;
        if (!fields.characterName || !fields.race) throw new Error("Preencha nome e raça.");
        if (fruit && !fields.fruitName) throw new Error("Informe o nome da fruta.");
        fields.updatedAt = new Date().toISOString();
        Object.assign(character, fields);
      });
      broadcastBoard();
      sendPrivateCharacter(character.userId, character);
      return res.json({ character });
    } catch (error) {
      return handleError(res, error);
    }
  });

  app.post("/api/master/images", authMiddleware, masterMiddleware, async (req, res) => {
    if (!process.env.OPENAI_API_KEY) {
      return res.status(503).json({ error: "Geração de imagem indisponível: configure OPENAI_API_KEY no servidor." });
    }
    let prompt;
    try {
      prompt = cleanText(req.body && req.body.prompt, MAX_IMAGE_PROMPT_LENGTH, "Descrição da imagem");
      if (!prompt) throw new Error("Escreva uma descrição para a imagem.");
    } catch (error) {
      return handleError(res, error);
    }
    try {
      const response = await fetch("https://api.openai.com/v1/images/generations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-1",
          prompt,
          size: "1024x1024",
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(
          result.error && result.error.message
            ? `O serviço de imagens recusou a solicitação: ${result.error.message}`
            : "O serviço de imagens não conseguiu gerar a imagem.",
        );
      }
      const imageData = result.data && result.data[0] && result.data[0].b64_json;
      if (typeof imageData !== "string") {
        throw new Error("O serviço de imagens retornou uma resposta sem imagem.");
      }
      const filename = `${newId()}.png`;
      await fs.mkdir(IMAGE_DIR, { recursive: true });
      await fs.writeFile(path.join(IMAGE_DIR, filename), Buffer.from(imageData, "base64"));
      const image = {
        id: newId(),
        filename,
        prompt,
        createdBy: req.user.username,
        createdAt: new Date().toISOString(),
      };
      await mutate(() => {
        state.images.push(image);
        state.images = state.images.slice(-30);
      });
      const publicImage = { ...image, url: `/api/media/${filename}` };
      io.emit("image:new", publicImage);
      return res.status(201).json(publicImage);
    } catch (error) {
      return handleError(res, error, 502);
    }
  });

  app.use("/api", (req, res) => {
    res.status(404).json({ error: "Rota não encontrada." });
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    const session = typeof token === "string" ? sessions.get(token) : null;
    if (!session || session.expiresAt <= Date.now() || !getUser(session.userId)) {
      return next(new Error("Sessão inválida."));
    }
    socket.data.token = token;
    socket.data.userId = session.userId;
    return next();
  });

  io.on("connection", (socket) => {
    const token = socket.data.token;
    const sockets = socketByToken.get(token) || [];
    sockets.push(socket);
    socketByToken.set(token, sockets);
    socket.on("disconnect", () => {
      const remaining = (socketByToken.get(token) || []).filter((item) => item !== socket);
      if (remaining.length) socketByToken.set(token, remaining);
      else socketByToken.delete(token);
    });
  });

  async function sendMasterPasswordEmail() {
    const config = [
      process.env.SMTP_HOST,
      process.env.SMTP_USER,
      process.env.SMTP_PASSWORD,
      MASTER_EMAIL,
    ];
    if (state.meta.masterEmailSent) return;
    if (config.some((value) => !value)) {
      console.warn("E-mail da senha mestre não enviado: configure SMTP e MASTER_EMAIL no arquivo .env.");
      return;
    }
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true",
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASSWORD,
      },
    });
    try {
      await transporter.sendMail({
        from: process.env.MAIL_FROM || process.env.SMTP_USER,
        to: MASTER_EMAIL,
        subject: "Senha do mestre — Marés & Lendas",
        text: `Sua senha do mestre é: ${MASTER_PASSWORD}\n\nGuarde esta mensagem em local seguro. A senha não é exibida no site.`,
      });
      await mutate(() => {
        state.meta.masterEmailSent = true;
      });
      console.info("Senha do mestre enviada ao endereço configurado.");
    } catch (error) {
      console.error(`Não foi possível enviar o e-mail da senha mestre: ${error.message}`);
    }
  }

  async function start() {
    state = await loadState(dataFile);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    const listeningPort = address && typeof address === "object" ? address.port : port;
    console.info(`Marés & Lendas disponível em http://localhost:${listeningPort}`);
    await sendMasterPasswordEmail();
  }

  return {
    app,
    io,
    server,
    start,
    close: () => new Promise((resolve, reject) => {
      io.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

if (require.main === module) {
  createGameServer().start().catch((error) => {
    console.error(`Não foi possível iniciar o servidor: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createGameServer, ATTRIBUTE_NAMES, DAMAGE_TYPES };
