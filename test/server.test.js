const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { test } = require("node:test");

process.env.MASTER_PASSWORD = "correct-horse-battery-staple";

const { io: connectSocket } = require("socket.io-client");
const { createGameServer, ATTRIBUTE_NAMES, DAMAGE_TYPES } = require("../server");

async function post(baseUrl, route, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { response, data: await response.json() };
}

async function get(baseUrl, route, token) {
  const response = await fetch(`${baseUrl}${route}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { response, data: await response.json() };
}

test("enforces creation rolls, keeps private data private, and broadcasts chat", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mares-e-lendas-"));
  const game = createGameServer({ port: 0, dataDir });
  await game.start();
  t.after(async () => {
    await game.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const address = game.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const tooShortPassword = await post(baseUrl, "/api/auth/register", {
    username: "Quatro",
    password: "abcd",
  });
  assert.equal(tooShortPassword.response.status, 400);
  const minimumPassword = await post(baseUrl, "/api/auth/register", {
    username: "Cinco",
    password: "abc12",
  });
  assert.equal(minimumPassword.response.status, 201);
  const simpleDisplayName = await post(baseUrl, "/api/auth/register", {
    username: "João da Silva",
    password: "senha-segura",
  });
  assert.equal(simpleDisplayName.response.status, 201);
  const emptyDisplayName = await post(baseUrl, "/api/auth/register", {
    username: "   ",
    password: "senha-segura",
  });
  assert.equal(emptyDisplayName.response.status, 400);

  const aliceResult = await post(baseUrl, "/api/auth/register", {
    username: "Alice",
    password: "senha-forte-da-alice",
  });
  assert.equal(aliceResult.response.status, 201);
  const aliceToken = aliceResult.data.token;

  const bobResult = await post(baseUrl, "/api/auth/register", {
    username: "Beto",
    password: "senha-forte-do-beto",
  });
  assert.equal(bobResult.response.status, 201);
  const bobToken = bobResult.data.token;

  const lockedRoll = await post(baseUrl, "/api/chat", { text: "/roll 1d4" }, aliceToken);
  assert.equal(lockedRoll.response.status, 403);

  const firstRolls = await Promise.all([
    post(baseUrl, "/api/setup/d20", {}, aliceToken),
    post(baseUrl, "/api/setup/d20", {}, aliceToken),
  ]);
  assert.deepEqual(firstRolls.map(({ response }) => response.status).sort(), [200, 409]);
  const setup = firstRolls.find(({ response }) => response.status === 200);
  assert.ok(setup.data.result >= 1 && setup.data.result <= 20);

  for (const attribute of ATTRIBUTE_NAMES) {
    const result = await post(baseUrl, `/api/attributes/${attribute}/roll`, {}, aliceToken);
    assert.equal(result.response.status, 200);
    assert.ok(result.data.result >= 1 && result.data.result <= 20);
  }
  const repeatedAttribute = await post(baseUrl, "/api/attributes/forca/roll", {}, aliceToken);
  assert.equal(repeatedAttribute.response.status, 409);

  const creation = await post(baseUrl, "/api/character", {
    characterName: "Mira",
    race: "Navegante",
    combatStyle: "Bastão",
    crewRole: "Cartógrafa",
    history: "Cresceu em uma ilha de ventos fortes.",
    objective: "Mapear o mar desconhecido.",
    fruit: false,
    attacks: Array.from({ length: 5 }, (_, index) => ({
      name: `Técnica ${index + 1}`,
      explanation: "Um movimento de combate.",
    })),
    inventory: ["segredo"],
    gold: 9999,
  }, aliceToken);
  assert.equal(creation.response.status, 201);

  const masteryRoll = await post(baseUrl, "/api/mastery/determination/roll", {}, aliceToken);
  assert.ok(masteryRoll.data.result >= 1 && masteryRoll.data.result <= 6);
  const attackRoll = await post(baseUrl, "/api/attacks/0/roll/hit", {}, aliceToken);
  assert.ok(attackRoll.data.result >= 1 && attackRoll.data.result <= 20);
  const attackDamage = await post(baseUrl, "/api/attacks/0/roll/damage", {}, aliceToken);
  assert.ok(attackDamage.data.result >= 1 && attackDamage.data.result <= 20);
  const damageType = await post(baseUrl, "/api/attacks/0/damage-type", {}, aliceToken);
  assert.ok(DAMAGE_TYPES.includes(damageType.data.damageType));

  const publicBoard = await get(baseUrl, "/api/characters", bobToken);
  assert.equal(publicBoard.response.status, 200);
  assert.equal(publicBoard.data.length, 1);
  assert.equal(Object.hasOwn(publicBoard.data[0], "inventory"), false);
  assert.equal(Object.hasOwn(publicBoard.data[0], "gold"), false);

  const alicePrivate = await get(baseUrl, "/api/me", aliceToken);
  assert.deepEqual(alicePrivate.data.character.inventory, []);
  assert.equal(alicePrivate.data.character.gold, 0);

  const bobSocket = connectSocket(baseUrl, {
    auth: { token: bobToken },
    transports: ["websocket"],
  });
  t.after(() => bobSocket.close());
  await once(bobSocket, "connect");
  const aliceSocket = connectSocket(baseUrl, {
    auth: { token: aliceToken },
    transports: ["websocket"],
  });
  t.after(() => aliceSocket.close());
  await once(aliceSocket, "connect");
  const incomingMessage = once(bobSocket, "chat:new");
  const chatRoll = await post(baseUrl, "/api/chat", { text: "/roll 1d6" }, aliceToken);
  assert.equal(chatRoll.response.status, 201);
  assert.equal(chatRoll.data.message.type, "roll");
  assert.ok(chatRoll.data.message.result >= 1 && chatRoll.data.message.result <= 6);
  const [broadcast] = await incomingMessage;
  assert.equal(broadcast.id, chatRoll.data.message.id);
  const normalMessageBroadcast = once(bobSocket, "chat:new");
  const normalMessage = await post(baseUrl, "/api/chat", { text: "Terra à vista!" }, aliceToken);
  assert.equal(normalMessage.data.message.type, "chat");
  assert.equal((await normalMessageBroadcast)[0].text, "Terra à vista!");
  const d4Roll = await post(baseUrl, "/api/chat", { text: "/roll 1d4" }, aliceToken);
  assert.ok(d4Roll.data.message.result >= 1 && d4Roll.data.message.result <= 4);

  const wrongAttempt = await post(baseUrl, "/api/master/unlock", { password: "wrong" }, bobToken);
  assert.equal(wrongAttempt.response.status, 401);
  const secondWrongAttempt = await post(baseUrl, "/api/master/unlock", { password: "wrong-again" }, bobToken);
  assert.equal(secondWrongAttempt.response.status, 403);
  assert.equal(secondWrongAttempt.data.lockedOut, true);
  const deniedAdmin = await get(baseUrl, "/api/master/characters", bobToken);
  assert.equal(deniedAdmin.response.status, 403);

  const masterUnlock = await post(
    baseUrl,
    "/api/master/unlock",
    { password: process.env.MASTER_PASSWORD },
    aliceToken,
  );
  assert.equal(masterUnlock.response.status, 200);
  const adminCharacters = await get(baseUrl, "/api/master/characters", aliceToken);
  assert.equal(adminCharacters.data[0].gold, 0);
  assert.deepEqual(adminCharacters.data[0].inventory, []);
  const updatedCharacter = {
    ...adminCharacters.data[0],
    gold: 125,
    inventory: ["mapa"],
  };
  const privateUpdate = once(aliceSocket, "character:private-update");
  const publicUpdate = once(bobSocket, "board:update");
  const savePrivateData = await fetch(
    `${baseUrl}/api/master/characters/${encodeURIComponent(updatedCharacter.userId)}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updatedCharacter),
    },
  );
  assert.equal(savePrivateData.status, 200);
  const [privateUpdateData] = await privateUpdate;
  const [publicUpdateData] = await publicUpdate;
  assert.equal(Object.hasOwn(publicUpdateData[0], "gold"), false);
  assert.equal(Object.hasOwn(publicUpdateData[0], "inventory"), false);
  assert.equal(privateUpdateData.gold, 125);
  const updatedPrivateSheet = await get(baseUrl, "/api/me", aliceToken);
  assert.deepEqual(updatedPrivateSheet.data.character.inventory, ["mapa"]);
  assert.equal(updatedPrivateSheet.data.character.gold, 125);
});
