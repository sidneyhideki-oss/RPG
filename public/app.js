const authView = document.querySelector("#authView");
const appView = document.querySelector("#appView");
const authForm = document.querySelector("#authForm");
const authError = document.querySelector("#authError");
const authSubmit = document.querySelector("#authSubmit");
const authTitle = document.querySelector("#authTitle");
const authSubtitle = document.querySelector("#authSubtitle");
const authTabs = {
  login: document.querySelector("#loginTab"),
  register: document.querySelector("#registerTab"),
};
const tokenKey = "mares-e-lendas-session";
const rememberedTokenKey = "mares-e-lendas-remembered-session";
const savedUsernameKey = "mares-e-lendas-saved-username";
const attributeLabels = {
  forca: "Força",
  destreza: "Destreza",
  constituicao: "Constituição",
  inteligencia: "Inteligência",
  sabedoria: "Sabedoria",
  carisma: "Carisma",
};

let isRegisterMode = false;
let token = localStorage.getItem(rememberedTokenKey) || sessionStorage.getItem(tokenKey);
let me = null;
let socket = null;
let toastTimer = null;
let masterCharacters = [];
let currentImages = [];
let knownMessageIds = new Set();

const savedUsername = localStorage.getItem(savedUsernameKey);
if (savedUsername) document.querySelector("#username").value = savedUsername;

async function api(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(url, { ...options, headers });
  const data = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    if (response.status === 401 && token) return expireSession(data.error);
    const error = new Error(data && data.error ? data.error : "Não foi possível concluir a solicitação.");
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function showToast(message, isError = false) {
  const toast = document.querySelector("#toast");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function showAuthError(message) {
  authError.textContent = message;
  authError.hidden = !message;
}

function setAuthMode(register) {
  isRegisterMode = register;
  authTabs.login.classList.toggle("active", !register);
  authTabs.register.classList.toggle("active", register);
  authTabs.login.setAttribute("aria-selected", String(!register));
  authTabs.register.setAttribute("aria-selected", String(register));
  authTitle.textContent = register ? "Criar conta de jogador" : "Entrar na tripulação";
  authSubtitle.textContent = register
    ? "Sua conta guarda os giros e a ficha do seu personagem."
    : "Entre com sua conta para continuar sua aventura.";
  authSubmit.textContent = register ? "Criar conta" : "Entrar";
  document.querySelector("#passwordHint").textContent = register
    ? "Use uma senha com pelo menos 5 caracteres."
    : "Use a senha cadastrada na sua conta.";
  document.querySelector("#password").autocomplete = register ? "new-password" : "current-password";
  showAuthError("");
}

function expireSession(message) {
  disconnectSocket();
  token = null;
  me = null;
  sessionStorage.removeItem(tokenKey);
  localStorage.removeItem(rememberedTokenKey);
  appView.hidden = true;
  authView.hidden = false;
  closeMasterPanel();
  if (message) showAuthError(message);
  return null;
}

function setConnection(connected) {
  const connection = document.querySelector(".connection");
  connection.classList.toggle("offline", !connected);
  document.querySelector("#connectionText").textContent = connected
    ? "tripulação conectada"
    : "reconectando ao convés";
}

function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  setConnection(false);
}

function connectSocket() {
  disconnectSocket();
  socket = window.io({ auth: { token } });
  socket.on("connect", () => setConnection(true));
  socket.on("disconnect", () => setConnection(false));
  socket.on("connect_error", (error) => {
    setConnection(false);
    if (error.message === "Sessão inválida.") expireSession("Sua sessão em tempo real expirou. Entre novamente.");
  });
  socket.on("auth:expired", () => expireSession("Sua sessão foi encerrada."));
  socket.on("board:update", renderCrew);
  socket.on("chat:new", appendMessage);
  socket.on("image:new", appendImage);
  socket.on("character:private-update", (character) => {
    if (me && character.userId === me.user.id) {
      me.character = character;
      renderMySheet();
    }
  });
  socket.on("role:update", async (role) => {
    if (role.isMaster) {
      try {
        await loadMasterCharacters();
        document.querySelector("#masterGate").hidden = true;
        document.querySelector("#masterContent").hidden = false;
      } catch (error) {
        showToast(error.message, true);
      }
    }
  });
}

async function showGame(data) {
  if (!data) return;
  me = data;
  authView.hidden = true;
  appView.hidden = false;
  document.querySelector("#currentUsername").textContent = me.user.username;
  document.querySelector("#avatarInitial").textContent = me.user.username.slice(0, 1).toUpperCase();
  document.querySelector("#openMaster").textContent = me.isMaster ? "Painel do mestre" : "Área do mestre";
  updateCreationState();
  renderMySheet();
  renderCrew(await api("/api/characters"));
  renderMessages(await api("/api/chat"));
  currentImages = await api("/api/images");
  renderGallery();
  connectSocket();
}

async function boot() {
  if (!token) return;
  try {
    const data = await api("/api/me");
    if (data) await showGame(data);
  } catch (error) {
    expireSession(error.message);
  }
}

authTabs.login.addEventListener("click", () => setAuthMode(false));
authTabs.register.addEventListener("click", () => setAuthMode(true));
authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showAuthError("");
  const username = document.querySelector("#username").value.trim();
  const password = document.querySelector("#password").value;
  try {
    const result = await api(isRegisterMode ? "/api/auth/register" : "/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
    token = result.token;
    const rememberMe = document.querySelector("#rememberMe").checked;
    localStorage.setItem(savedUsernameKey, username);
    if (rememberMe) {
      localStorage.setItem(rememberedTokenKey, token);
      sessionStorage.removeItem(tokenKey);
    } else {
      localStorage.removeItem(rememberedTokenKey);
      sessionStorage.setItem(tokenKey, token);
    }
    await showGame(await api("/api/me"));
    authForm.reset();
  } catch (error) {
    showAuthError(error.message);
  }
});

function updateCreationState() {
  const setupStep = document.querySelector("#setupStep");
  const setupButton = document.querySelector("#setupRollButton");
  const attributeSetup = document.querySelector("#attributeSetup");
  const hasCharacter = Boolean(me.character);
  setupStep.hidden = hasCharacter;
  if (hasCharacter) return;
  document.querySelector("#cancelSheetEdit").hidden = true;

  const hasSetupRoll = me.setupRoll !== null;
  setupButton.disabled = hasSetupRoll;
  setupButton.textContent = hasSetupRoll ? `D20 de criação: ${me.setupRoll} · já girado` : "Girar D20 de criação";
  document.querySelector("#setupDieValue").textContent = hasSetupRoll ? me.setupRoll : "20";
  document.querySelector("#setupTitle").textContent = hasSetupRoll ? "Agora, seus atributos" : "Seu primeiro giro";
  document.querySelector("#setupDescription").textContent = hasSetupRoll
    ? "O D20 liberou os dados. Gire a roleta uma vez para cada atributo."
    : "Gire seu D20 uma única vez para abrir a criação da ficha.";
  attributeSetup.hidden = !hasSetupRoll;
  for (const button of document.querySelectorAll("[data-die='4'], [data-die='6']")) {
    button.disabled = !hasSetupRoll;
  }
  renderAttributeRolls();
  if (hasSetupRoll && Object.keys(me.statRolls).length === 6) {
    document.querySelector("#characterForm").hidden = false;
    document.querySelector("#characterFormTitle").textContent = "Montar sua ficha";
    document.querySelector("#saveCharacterButton").textContent = "Criar ficha";
    setFormEditable(true);
  }
}

function setFormEditable(editable) {
  const form = document.querySelector("#characterForm");
  for (const field of form.querySelectorAll("input, textarea, button[type='submit']")) {
    if (field.id !== "fruit") field.disabled = !editable;
  }
  document.querySelector("#fruit").disabled = !editable;
}

function renderAttributeRolls() {
  const container = document.querySelector("#attributeRolls");
  container.replaceChildren();
  for (const [attribute, label] of Object.entries(attributeLabels)) {
    const used = Object.hasOwn(me.statRolls, attribute);
    const row = document.createElement("div");
    row.className = "attribute-roll";
    const title = document.createElement("span");
    title.textContent = label;
    const value = document.createElement("strong");
    value.textContent = used ? String(me.statRolls[attribute]) : "—";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = used ? "Girada" : "Girar";
    button.disabled = used;
    button.addEventListener("click", () => rollAttribute(attribute));
    row.append(title, value, button);
    container.append(row);
  }
}

document.querySelector("#setupRollButton").addEventListener("click", async () => {
  try {
    const result = await api("/api/setup/d20", { method: "POST", body: "{}" });
    me.setupRoll = result.setupRoll;
    updateCreationState();
    showToast(`Seu D20 de criação deu ${result.result}. O resultado foi registrado.`);
  } catch (error) {
    showToast(error.message, true);
  }
});

async function refreshMe() {
  me = await api("/api/me");
  updateCreationState();
  renderMySheet();
}

async function rollAttribute(attribute) {
  try {
    const result = await api(`/api/attributes/${attribute}/roll`, { method: "POST", body: "{}" });
    me.statRolls[attribute] = result.result;
    updateCreationState();
    showToast(`${attributeLabels[attribute]}: ${result.result}. Esta roleta não pode ser repetida.`);
  } catch (error) {
    showToast(error.message, true);
  }
}

function makeAttackFields() {
  const container = document.querySelector("#attackFields");
  container.replaceChildren();
  for (let index = 0; index < 5; index += 1) {
    const group = document.createElement("div");
    group.className = "attack-input-group";
    const title = document.createElement("span");
    title.textContent = `ATAQUE ${index + 1}`;
    const name = document.createElement("input");
    name.name = `attack-${index}-name`;
    name.maxLength = 60;
    name.placeholder = "Nome do ataque";
    const explanation = document.createElement("textarea");
    explanation.name = `attack-${index}-explanation`;
    explanation.maxLength = 300;
    explanation.rows = 2;
    explanation.placeholder = "Como funciona este ataque?";
    group.append(title, name, explanation);
    container.append(group);
  }
}

makeAttackFields();
document.querySelector("#fruit").addEventListener("change", (event) => {
  document.querySelector("#fruitNameGroup").hidden = !event.target.checked;
  document.querySelector("#fruitName").required = event.target.checked;
});

function fillCharacterForm(character) {
  const form = document.querySelector("#characterForm");
  form.reset();
  form.elements.characterName.value = character ? character.characterName : "";
  form.elements.race.value = character ? character.race : "";
  form.elements.combatStyle.value = character ? character.combatStyle : "";
  form.elements.crewRole.value = character ? character.crewRole : "";
  form.elements.history.value = character ? character.history : "";
  form.elements.objective.value = character ? character.objective : "";
  form.elements.fruit.checked = character ? character.fruit : false;
  form.elements.fruitName.value = character ? character.fruitName : "";
  document.querySelector("#fruitNameGroup").hidden = !(character && character.fruit);
  document.querySelector("#fruitName").required = Boolean(character && character.fruit);
  const attackGroups = document.querySelectorAll(".attack-input-group");
  attackGroups.forEach((group, index) => {
    const attack = character ? character.attacks[index] : null;
    group.querySelector("input").value = attack ? attack.name : "";
    group.querySelector("textarea").value = attack ? attack.explanation : "";
  });
}

function characterFormData() {
  const form = document.querySelector("#characterForm");
  const attacks = Array.from(document.querySelectorAll(".attack-input-group")).map((group) => ({
    name: group.querySelector("input").value.trim(),
    explanation: group.querySelector("textarea").value.trim(),
  }));
  return {
    characterName: form.elements.characterName.value.trim(),
    race: form.elements.race.value.trim(),
    combatStyle: form.elements.combatStyle.value.trim(),
    crewRole: form.elements.crewRole.value.trim(),
    history: form.elements.history.value.trim(),
    objective: form.elements.objective.value.trim(),
    fruit: form.elements.fruit.checked,
    fruitName: form.elements.fruitName.value.trim(),
    attacks,
  };
}

document.querySelector("#characterForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorEl = document.querySelector("#characterError");
  errorEl.hidden = true;
  const isCreating = !me.character;
  try {
    const result = await api("/api/character", {
      method: isCreating ? "POST" : "PUT",
      body: JSON.stringify(characterFormData()),
    });
    me.character = result.character;
    document.querySelector("#characterForm").hidden = true;
    await refreshMe();
    renderCrew(await api("/api/characters"));
    showToast(isCreating ? "Sua ficha foi criada." : "Ficha salva no seu diário de bordo.");
  } catch (error) {
    errorEl.textContent = error.message;
    errorEl.hidden = false;
  }
});

document.querySelector("#editSheetButton").addEventListener("click", () => {
  fillCharacterForm(me.character);
  document.querySelector("#cancelSheetEdit").hidden = false;
  document.querySelector("#characterFormTitle").textContent = "Editar sua ficha";
  document.querySelector("#saveCharacterButton").textContent = "Salvar alterações";
  document.querySelector("#characterForm").hidden = false;
  document.querySelector("#sheetView").hidden = true;
  setFormEditable(true);
});

document.querySelector("#cancelSheetEdit").addEventListener("click", () => {
  document.querySelector("#characterForm").hidden = true;
  document.querySelector("#characterError").hidden = true;
  if (me.character) document.querySelector("#sheetView").hidden = false;
  else renderAttributeRolls();
});

function renderMySheet() {
  const character = me && me.character;
  const sheetView = document.querySelector("#sheetView");
  const form = document.querySelector("#characterForm");
  const setupStep = document.querySelector("#setupStep");
  if (!character) {
    sheetView.hidden = true;
    if (me && me.setupRoll !== null && Object.keys(me.statRolls).length === 6 && form.hidden) {
      fillCharacterForm(null);
      form.hidden = false;
      document.querySelector("#characterFormTitle").textContent = "Montar sua ficha";
      document.querySelector("#saveCharacterButton").textContent = "Criar ficha";
      setFormEditable(true);
    }
    return;
  }
  setupStep.hidden = true;
  if (!form.hidden) return;
  sheetView.hidden = false;
  document.querySelector("#sheetCharacterName").textContent = character.characterName;
  document.querySelector("#characterMedallion").textContent = character.characterName.slice(0, 1).toUpperCase();
  document.querySelector("#sheetIdentity").textContent = `${character.race} · ${me.user.username}`;
  document.querySelector("#sheetFruit").textContent = character.fruit ? character.fruitName : "Nenhuma";
  document.querySelector("#sheetStyle").textContent = character.combatStyle || "—";
  document.querySelector("#sheetRole").textContent = character.crewRole || "—";
  document.querySelector("#sheetHistory").textContent = character.history || "Ainda não registrada.";
  document.querySelector("#sheetObjective").textContent = character.objective || "Ainda não registrado.";
  document.querySelector("#masteryDetermination").textContent = `${character.mastery.determination} / 6`;
  document.querySelector("#masteryPerception").textContent = `${character.mastery.perception} / 6`;
  document.querySelector("#privateInventory").textContent = character.inventory.length
    ? character.inventory.join(" · ")
    : "Seu inventário está vazio.";
  document.querySelector("#privateGold").textContent = character.gold.toLocaleString("pt-BR");

  const stats = document.querySelector("#sheetStats");
  stats.replaceChildren();
  for (const [attribute, label] of Object.entries(attributeLabels)) {
    const cell = document.createElement("div");
    cell.className = "stat-cell";
    const name = document.createElement("span");
    name.textContent = label;
    const value = document.createElement("strong");
    value.textContent = String(character.stats[attribute]);
    cell.append(name, value);
    stats.append(cell);
  }
  renderAttacks(character);
}

function renderAttacks(character) {
  const container = document.querySelector("#attackList");
  container.replaceChildren();
  character.attacks.forEach((attack, index) => {
    const item = document.createElement("article");
    item.className = "attack-item";
    const title = document.createElement("h4");
    title.textContent = attack.name || `Ataque ${index + 1}`;
    const explanation = document.createElement("p");
    explanation.textContent = attack.explanation || "Descrição ainda não adicionada.";
    const meta = document.createElement("div");
    meta.className = "attack-meta";
    const type = document.createElement("span");
    type.textContent = `Dano: ${attack.damageType}`;
    meta.append(type);
    const actions = document.createElement("div");
    actions.className = "attack-actions";
    const hit = document.createElement("button");
    hit.type = "button";
    hit.textContent = "Acerto D20";
    hit.addEventListener("click", () => rollAttack(index, "hit"));
    const damage = document.createElement("button");
    damage.type = "button";
    damage.textContent = "Dano D20";
    damage.addEventListener("click", () => rollAttack(index, "damage"));
    const damageType = document.createElement("button");
    damageType.type = "button";
    damageType.textContent = "Roleta de dano";
    damageType.addEventListener("click", () => rollDamageType(index));
    actions.append(hit, damage, damageType);
    item.append(title, explanation, meta, actions);
    container.append(item);
  });
}

async function rollAttack(index, kind) {
  try {
    const result = await api(`/api/attacks/${index}/roll/${kind}`, { method: "POST", body: "{}" });
    showLastRoll(`${kind === "hit" ? "Acerto" : "Dano"}: ${result.result} · D20`);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function rollDamageType(index) {
  try {
    const result = await api(`/api/attacks/${index}/damage-type`, { method: "POST", body: "{}" });
    await refreshMe();
    showToast(`Tipo de dano sorteado: ${result.damageType}.`);
  } catch (error) {
    showToast(error.message, true);
  }
}

for (const button of document.querySelectorAll("[data-mastery]")) {
  button.addEventListener("click", async () => {
    try {
      const result = await api(`/api/mastery/${button.dataset.mastery}/roll`, { method: "POST", body: "{}" });
      await refreshMe();
      showToast(`Maestria: ${result.result} / 6.`);
    } catch (error) {
      showToast(error.message, true);
    }
  });
}

function showLastRoll(message) {
  const result = document.querySelector("#lastRoll");
  result.replaceChildren();
  const mark = document.createElement("span");
  mark.textContent = "✦";
  result.append(mark, document.createTextNode(` ${message}`));
}

for (const button of document.querySelectorAll("[data-die]")) {
  button.addEventListener("click", () => rollInChat(Number(button.dataset.die)));
}

async function rollInChat(sides) {
  try {
    const result = await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ text: `/roll 1d${sides}` }),
    });
    showLastRoll(`D${sides}: ${result.message.result}`);
  } catch (error) {
    showToast(error.message, true);
  }
}

function renderCrew(characters) {
  const grid = document.querySelector("#crewGrid");
  grid.replaceChildren();
  document.querySelector("#crewCount").textContent = `${characters.length} ${characters.length === 1 ? "jogador" : "jogadores"}`;
  if (!characters.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    const symbol = document.createElement("span");
    symbol.textContent = "⌁";
    const text = document.createElement("p");
    text.textContent = "Ainda não há personagens no convés.";
    const subtext = document.createElement("small");
    subtext.textContent = "A primeira ficha aparecerá aqui.";
    empty.append(symbol, text, subtext);
    grid.append(empty);
    return;
  }
  for (const character of characters) {
    const card = document.createElement("article");
    card.className = `crew-person${me && character.userId === me.user.id ? " mine" : ""}`;
    const heading = document.createElement("div");
    heading.className = "crew-person-heading";
    const medallion = document.createElement("div");
    medallion.className = "character-medallion";
    medallion.textContent = character.characterName.slice(0, 1).toUpperCase();
    const titleBlock = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = character.characterName;
    const username = document.createElement("p");
    username.textContent = `${character.race} · ${character.username}`;
    titleBlock.append(title, username);
    heading.append(medallion, titleBlock);
    const stats = document.createElement("div");
    stats.className = "crew-stats";
    for (const [attribute, label] of Object.entries(attributeLabels)) {
      const stat = document.createElement("span");
      stat.textContent = `${label.slice(0, 3)} ${character.stats[attribute]}`;
      stats.append(stat);
    }
    const story = document.createElement("p");
    story.textContent = character.history || "História ainda não registrada.";
    const objective = document.createElement("p");
    objective.textContent = `Objetivo: ${character.objective || "a definir"}`;
    const fruit = document.createElement("p");
    fruit.textContent = character.fruit ? `Fruta: ${character.fruitName}` : "Sem fruta especial";
    card.append(heading, stats, story, objective, fruit);
    grid.append(card);
  }
}

const chatForm = document.querySelector("#chatForm");
chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.querySelector("#chatInput");
  const text = input.value.trim();
  if (!text) return;
  try {
    const result = await api("/api/chat", { method: "POST", body: JSON.stringify({ text }) });
    input.value = "";
    if (result.message.type === "roll") {
      showLastRoll(`D${result.message.sides}: ${result.message.result}`);
    }
  } catch (error) {
    showToast(error.message, true);
  }
});

function renderMessages(messages) {
  const container = document.querySelector("#chatMessages");
  container.replaceChildren();
  knownMessageIds = new Set();
  if (!messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state chat-empty";
    const symbol = document.createElement("span");
    symbol.textContent = "✦";
    const text = document.createElement("p");
    text.textContent = "O convés está em silêncio.";
    const hint = document.createElement("small");
    hint.textContent = "Comece a conversa com sua tripulação.";
    empty.append(symbol, text, hint);
    container.append(empty);
    return;
  }
  for (const message of messages) appendMessage(message);
}

function appendMessage(message) {
  if (!message || knownMessageIds.has(message.id)) return;
  const container = document.querySelector("#chatMessages");
  if (!container || !appView || appView.hidden) return;
  knownMessageIds.add(message.id);
  const empty = container.querySelector(".chat-empty");
  if (empty) empty.remove();
  const item = document.createElement("article");
  const own = me && message.userId === me.user.id;
  item.className = `chat-message${own ? " own" : ""}${message.type === "roll" ? " roll" : ""}`;
  const author = document.createElement("span");
  author.className = "chat-author";
  author.textContent = message.username;
  const bubble = document.createElement("div");
  bubble.className = "chat-bubble";
  bubble.textContent = message.type === "roll" ? `✦ ${message.username} ${message.text}` : message.text;
  item.append(author, bubble);
  if (message.createdAt) {
    const time = document.createElement("time");
    time.className = "chat-time";
    time.dateTime = message.createdAt;
    time.textContent = new Date(message.createdAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    item.append(time);
  }
  container.append(item);
  while (container.children.length > 100) container.firstElementChild.remove();
  container.scrollTop = container.scrollHeight;
}

function renderGallery() {
  const gallery = document.querySelector("#imageGallery");
  gallery.replaceChildren();
  if (!currentImages.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Nenhuma imagem foi criada ainda.";
    gallery.append(empty);
    return;
  }
  const images = [...currentImages];
  currentImages = [];
  for (const image of images) appendImage(image);
}

function appendImage(image) {
  if (!image || currentImages.some((item) => item.id === image.id)) return;
  currentImages.push(image);
  if (currentImages.length > 30) currentImages.shift();
  const gallery = document.querySelector("#imageGallery");
  if (!gallery) return;
  const empty = gallery.querySelector(":scope > .muted");
  if (empty) empty.remove();
  const tile = document.createElement("article");
  tile.className = "image-tile";
  const img = document.createElement("img");
  img.src = image.url || `/media/${encodeURIComponent(image.filename)}`;
  img.alt = image.prompt;
  img.loading = "lazy";
  const caption = document.createElement("p");
  caption.textContent = `${image.prompt} · ${image.createdBy}`;
  tile.append(img, caption);
  gallery.prepend(tile);
}

const masterModal = document.querySelector("#masterModal");

function closeMasterPanel() {
  if (!masterModal) return;
  masterModal.hidden = true;
  document.querySelector("#masterPassword").value = "";
  document.querySelector("#masterError").hidden = true;
  document.querySelector("#masterGate").hidden = false;
  document.querySelector("#masterContent").hidden = true;
}

async function loadMasterCharacters() {
  masterCharacters = await api("/api/master/characters");
  const select = document.querySelector("#masterCharacterSelect");
  const selectedId = select.value;
  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Selecione uma ficha";
  select.append(placeholder);
  for (const character of masterCharacters) {
    const option = document.createElement("option");
    option.value = character.userId;
    option.textContent = `${character.characterName} — ${character.username}`;
    select.append(option);
  }
  if (masterCharacters.some((character) => character.userId === selectedId)) select.value = selectedId;
  loadSelectedMasterCharacter();
}

function loadSelectedMasterCharacter() {
  const id = document.querySelector("#masterCharacterSelect").value;
  const character = masterCharacters.find((item) => item.userId === id);
  document.querySelector("#masterCharacterJson").value = character
    ? JSON.stringify(character, null, 2)
    : "";
}

document.querySelector("#masterCharacterSelect").addEventListener("change", loadSelectedMasterCharacter);

document.querySelector("#openMaster").addEventListener("click", async () => {
  masterModal.hidden = false;
  if (me.isMaster) {
    document.querySelector("#masterGate").hidden = true;
    document.querySelector("#masterContent").hidden = false;
    try {
      await loadMasterCharacters();
    } catch (error) {
      showToast(error.message, true);
    }
  }
  document.querySelector("#masterPassword").focus();
});

document.querySelector("#closeMaster").addEventListener("click", closeMasterPanel);
document.querySelector("#masterBack").addEventListener("click", closeMasterPanel);
document.querySelector("#masterDone").addEventListener("click", closeMasterPanel);
masterModal.addEventListener("click", (event) => {
  if (event.target === masterModal) closeMasterPanel();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !masterModal.hidden) closeMasterPanel();
});

document.querySelector("#masterForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errorEl = document.querySelector("#masterError");
  errorEl.hidden = true;
  try {
    await api("/api/master/unlock", {
      method: "POST",
      body: JSON.stringify({ password: document.querySelector("#masterPassword").value }),
    });
    me.isMaster = true;
    document.querySelector("#openMaster").textContent = "Painel do mestre";
    document.querySelector("#masterGate").hidden = true;
    document.querySelector("#masterContent").hidden = false;
    await loadMasterCharacters();
    showToast("Acesso do mestre liberado.");
  } catch (error) {
    if (error.data && error.data.lockedOut) {
      closeMasterPanel();
      showToast(error.message, true);
      return;
    }
    errorEl.textContent = error.message;
    errorEl.hidden = false;
    document.querySelector("#masterPassword").value = "";
    document.querySelector("#masterPassword").focus();
  }
});

document.querySelector("#saveMasterCharacter").addEventListener("click", async () => {
  const errorEl = document.querySelector("#masterCharacterError");
  errorEl.hidden = true;
  const id = document.querySelector("#masterCharacterSelect").value;
  if (!id) {
    errorEl.textContent = "Selecione uma ficha.";
    errorEl.hidden = false;
    return;
  }
  try {
    const character = JSON.parse(document.querySelector("#masterCharacterJson").value);
    await api(`/api/master/characters/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(character),
    });
    await loadMasterCharacters();
    renderCrew(await api("/api/characters"));
    showToast("Ficha atualizada pelo mestre.");
  } catch (error) {
    errorEl.textContent = error instanceof SyntaxError
      ? "O JSON da ficha não está válido."
      : error.message;
    errorEl.hidden = false;
  }
});

document.querySelector("#generateImage").addEventListener("click", async () => {
  const button = document.querySelector("#generateImage");
  const errorEl = document.querySelector("#imageError");
  errorEl.hidden = true;
  button.disabled = true;
  button.textContent = "Criando imagem...";
  try {
    const image = await api("/api/master/images", {
      method: "POST",
      body: JSON.stringify({ prompt: document.querySelector("#imagePrompt").value.trim() }),
    });
    appendImage(image);
    document.querySelector("#imagePrompt").value = "";
    showToast("Imagem criada e compartilhada com a tripulação.");
  } catch (error) {
    errorEl.textContent = error.message;
    errorEl.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Criar imagem com IA";
  }
});

document.querySelector("#logoutButton").addEventListener("click", async () => {
  disconnectSocket();
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch (error) {
    if (error.status !== 401) showToast(error.message, true);
  }
  expireSession("");
});

boot();
