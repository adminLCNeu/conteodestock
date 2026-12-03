/* ============================================================
   Conteo de Inventario - lógica principal
   Pantallas: login -> location -> count (stock) -> askWaste -> count (desperdicio)
              -> envioDest -> count (envío a cada sucursal) -> summary
   El Stock y el Desperdicio comparten el mismo listado de productos
   y terminan en UN SOLO Excel con dos pestañas: "Stock" y "Desperdicio".
   ============================================================ */

// Versión visible de la app (se muestra en pantalla para poder confirmar
// a simple vista, sin herramientas técnicas, si un celular ya actualizó o
// sigue con una versión vieja en caché). Bumpear junto con CACHE_NAME en
// service-worker.js cada vez que se sube un cambio.
const APP_VERSION = 'v53';

const STORAGE_KEY = 'inv_current_count';
const HISTORY_KEY = 'inv_history';
const SESSION_KEY = 'inv_logged_user';
const BACKUP_KEY = 'inv_current_backup'; // copia del último conteo en curso que se reemplazó o descartó
const PREV_STOCK_KEY = 'inv_prev_stock'; // registro del último stock enviado, por sucursal + modo
const PRICE_OVERRIDES_KEY = 'inv_price_overrides'; // { [code]: { price1, price2 } } -- ediciones de precio hechas en este celular
const PRICE_HISTORY_KEY = 'inv_price_history';       // [{ code, name, oldPrice1, newPrice1, oldPrice2, newPrice2, user, at }]

let state = {
  screen: 'login',     // login | location | mode | changePassword | count | askWaste | summary
  currentUser: null,
  location: null,
  mode: null,           // 'semanal' | 'mensual' -- qué tipo de conteo se está haciendo
  stage: 'stock',       // 'stock' | 'desperdicio' | 'envio' -- qué se está contando ahora mismo
  startedAt: null,
  stockCounts: {},       // { code: qty }
  wasteCounts: {},        // { code: qty }
  wasteNotes: {},          // { code: 'motivo del desperdicio' }
  heladoDetails: { stock: {}, desperdicio: {} }, // { code: { vasquetas, manualKg } } -- solo para HELADO (KG)
  boxDetails: { stock: {}, desperdicio: {} },      // { code: { cajas, udXCaja, sueltas, manualWeight, manualExtra } } -- para el resto (menos ice pops)
  generalNote: '',      // nota libre opcional, cargada al preguntar por el desperdicio
  envios: {},           // { [sucursalDestino]: { counts: {code: qty}, heladoDetails: {}, boxDetails: {} } }
  envioDest: null,      // sucursal destino que se está cargando ahora (solo en stage 'envio')
  envioGroup: 'terminados', // 'terminados' | 'materia' | 'local' -- qué parte del listado de envíos se ve
  undoStack: [],            // [{ stage, code, prevValue }] -- para el botón Deshacer
  search: '',
  activeCategory: 'Todas',
  viewingHistoryId: null, // when set, summary shows a read-only past count
  priceSearch: '', // buscador de la pantalla de Precios (independiente del buscador de conteo)
};

const app = document.getElementById('app');

/* ---------------- Persistence ---------------- */

function saveCurrent() {
  if (!state.location) return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    location: state.location,
    mode: state.mode,
    stage: state.stage,
    startedAt: state.startedAt,
    stockCounts: state.stockCounts,
    wasteCounts: state.wasteCounts,
    wasteNotes: state.wasteNotes,
    heladoDetails: state.heladoDetails,
    boxDetails: state.boxDetails,
    generalNote: state.generalNote,
    envios: state.envios,
    envioDest: state.envioDest,
  }));
}

/* Copias de seguridad de conteos en curso reemplazados o descartados (las últimas 5). */
function loadBackups() {
  try {
    const v = JSON.parse(localStorage.getItem(BACKUP_KEY) || '[]');
    if (Array.isArray(v)) return v;
    return v && v.data ? [v] : []; // formato viejo (una sola copia)
  } catch (e) { return []; }
}
function pushBackup(cur) {
  if (!cur) return;
  const list = loadBackups();
  list.unshift({ savedAt: new Date().toISOString(), data: cur });
  try { localStorage.setItem(BACKUP_KEY, JSON.stringify(list.slice(0, 5))); } catch (e) {}
}
function countInProgress(cur) {
  return cur ? countPositive(cur.stockCounts) + countPositive(cur.wasteCounts) + totalEnvioItems(cur.envios) : 0;
}

function loadCurrent() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function clearCurrent() {
  localStorage.removeItem(STORAGE_KEY);
}

function loadHistory() {
  const raw = localStorage.getItem(HISTORY_KEY);
  if (!raw) return [];
  try { return JSON.parse(raw); } catch (e) { return []; }
}

function saveHistory(entry) {
  const hist = loadHistory();
  hist.unshift(entry);
  // Keep at most 30 finished counts locally
  localStorage.setItem(HISTORY_KEY, JSON.stringify(hist.slice(0, 30)));
}

function deleteHistoryEntry(index) {
  const hist = loadHistory();
  hist.splice(index, 1);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(hist));
}

/* --- Registro de stock previo ---
   Cada vez que se finaliza y se comparte un conteo (semanal o mensual),
   guardamos ese stock como "el último enviado" para esa sucursal + ese
   modo. La próxima vez que alguien arranca el mismo tipo de conteo en la
   misma sucursal, puede ver junto a cada producto cuánto había la vez
   anterior, a modo de referencia (no se usa para calcular nada, es solo
   informativo). */
function loadPrevStockAll() {
  const raw = localStorage.getItem(PREV_STOCK_KEY);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function getPrevStock(location, mode) {
  const all = loadPrevStockAll();
  const own = (all[location] && all[location][mode]) || null;
  if (own) return own;
  return (typeof PREV_STOCK_SEED !== 'undefined' && PREV_STOCK_SEED[location] && PREV_STOCK_SEED[location][mode]) || null;
}

function savePrevStock(location, mode, stockCounts, savedAt, generatedBy) {
  if (!location || !mode) return;
  const all = loadPrevStockAll();
  if (!all[location]) all[location] = {};
  // Si el conteo anterior se guardó el mismo día (ej. se mandó el Excel de una
  // categoría que faltaba, como PACKAGING), se suman en vez de pisarse.
  const prev = all[location][mode];
  let merged = stockCounts || {};
  if (prev && prev.savedAt && savedAt && Math.abs(new Date(savedAt) - new Date(prev.savedAt)) < 24 * 3600 * 1000) {
    merged = Object.assign({}, prev.stockCounts, merged);
  }
  all[location][mode] = { stockCounts: merged, savedAt, generatedBy };
  localStorage.setItem(PREV_STOCK_KEY, JSON.stringify(all));
}

function findUser(username) {
  return USERS.find(u => u.username.toLowerCase() === String(username).toLowerCase());
}

function currentUserCanDelete() {
  const u = findUser(state.currentUser);
  return !!(u && u.canDelete);
}

function currentUserCanEditPrices() {
  const u = findUser(state.currentUser);
  return !!(u && u.canEditPrices);
}

// Sucursales que el usuario logueado puede contar.
// Si el usuario tiene "locations" en config.js, se limita a esas; si no, todas.
function allowedLocations() {
  const u = findUser(state.currentUser);
  if (u && Array.isArray(u.locations) && u.locations.length) {
    return LOCATIONS.filter(l => u.locations.includes(l.name));
  }
  return LOCATIONS;
}

/* --- Precios (Precio 1: Madrid/Málaga · Precio 2: BCN) ---
   Los precios "base" viven horneados en products.js (price1/price2 de cada
   producto), igual que pasa con USERS en config.js. Como la app no tiene
   servidor, cuando batodesrets edita un precio guardamos un "override" en
   el localStorage de ESE celular -- se usa al toque en ese dispositivo para
   valorizar conteos, pero para que TODOS los celulares vean el precio nuevo
   hay que descargar el products.js actualizado y subirlo a GitHub (como ya
   se hace con app.js/style.css). Cada cambio queda anotado en un historial,
   también guardado en este celular. */
function loadPriceOverrides() {
  const raw = localStorage.getItem(PRICE_OVERRIDES_KEY);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function savePriceOverrides(overrides) {
  localStorage.setItem(PRICE_OVERRIDES_KEY, JSON.stringify(overrides));
}

function getBaseProduct(code) {
  return PRODUCTS.find(p => String(p.code) === String(code));
}

function getEffectivePrice(code, field) {
  // field: 'price1' | 'price2'
  const overrides = loadPriceOverrides();
  const ov = overrides[code];
  if (ov && ov[field] !== undefined && ov[field] !== null && ov[field] !== '') return Number(ov[field]);
  const base = getBaseProduct(code);
  return base && base[field] !== null && base[field] !== undefined ? Number(base[field]) : null;
}

// Madrid y Málaga usan Precio 1; todas las sucursales de Barcelona (incluida
// la Fábrica BCN) usan Precio 2.
function priceFieldForLocation(location) {
  return /BCN/i.test(location || '') ? 'price2' : 'price1';
}

function priceLabelForLocation(location) {
  return priceFieldForLocation(location) === 'price2' ? 'Precio 2 (BCN)' : 'Precio 1 (Madrid / Málaga / Valencia)';
}

// En Madrid y Málaga el "Peso prom. (kg)" de cada helado viene precargado
// desde products.js (avgWeight) y no se puede editar a mano durante el
// conteo -- así todos cuentan siempre con el mismo peso de referencia.
// En las sucursales de BCN (incluida la Fábrica) se sigue permitiendo
// ingresarlo a mano, como hasta ahora.
// Si a algún producto puntual todavía no se le cargó avgWeight, se deja
// el campo editable como excepción (para no trabar el conteo) y se avisa.
function pesoHeladoBloqueado(location) {
  return priceFieldForLocation(location) === 'price1';
}

function loadPriceHistory() {
  const raw = localStorage.getItem(PRICE_HISTORY_KEY);
  if (!raw) return [];
  try { return JSON.parse(raw); } catch (e) { return []; }
}

function addPriceHistoryEntries(entries) {
  if (!entries || !entries.length) return;
  const hist = loadPriceHistory();
  hist.unshift(...entries);
  // Guardamos hasta 2000 cambios en este celular para no crecer sin límite.
  localStorage.setItem(PRICE_HISTORY_KEY, JSON.stringify(hist.slice(0, 2000)));
}

function loadSession() {
  return localStorage.getItem(SESSION_KEY);
}

function saveSession(username) {
  localStorage.setItem(SESSION_KEY, username);
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

/* --- Cambio de contraseña ---
   Los usuarios base viven en config.js (USERS), que es un archivo estático:
   la app no puede reescribirlo sola. Por eso, cuando alguien cambia su
   contraseña, guardamos un "override" en el localStorage de ESE celular.
   Esa nueva contraseña va a funcionar en ese celular/navegador. Si la
   persona usa otro dispositivo, ahí todavía va a pedir la contraseña
   original de config.js (a menos que la cambie ahí también). */
const PW_OVERRIDES_KEY = 'inv_pw_overrides';

function loadPasswordOverrides() {
  const raw = localStorage.getItem(PW_OVERRIDES_KEY);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function getEffectivePassword(username) {
  const overrides = loadPasswordOverrides();
  const key = username.toLowerCase();
  if (overrides[key]) return overrides[key];
  const u = findUser(username);
  return u ? u.password : null;
}

function setPasswordOverride(username, newPassword) {
  const overrides = loadPasswordOverrides();
  overrides[username.toLowerCase()] = newPassword;
  localStorage.setItem(PW_OVERRIDES_KEY, JSON.stringify(overrides));
}

/* ---------------- Íconos SVG inline ----------------
   Reemplazan los emojis usados como íconos funcionales (flechas, buscar,
   candado, tema, compartir, etc). Los emojis "decorativos" grandes de las
   pantallas de bienvenida (🍦🔒🗓️🗑️) se dejan igual, a propósito, para
   mantener un toque cálido/humano en esas pantallas. */
const ICONS = {
  chevronLeft: '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>',
  chevronRight: '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>',
  moon: '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M21 12.8A9 9 0 1111.2 3 7 7 0 0021 12.8z"/></svg>',
  sun: '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4.5"/><path d="M12 2v2.5M12 19.5V22M4.2 4.2l1.8 1.8M18 18l1.8 1.8M2 12h2.5M19.5 12H22M4.2 19.8L6 18M18 6l1.8-1.8"/></svg>',
  phone: '<svg class="icon-svg" viewBox="0 0 24 24"><rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/></svg>',
  desktop: '<svg class="icon-svg" viewBox="0 0 24 24"><rect x="2.5" y="4" width="19" height="13" rx="1.5"/><path d="M8 21h8M12 17v4"/></svg>',
  key: '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="8" cy="9" r="4.5"/><path d="M11.3 12.2L21 21.9M17.3 17.9l2.6-2.6M14.6 15.2l2.1-2.1"/></svg>',
  logout: '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>',
  search: '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M20 20l-4.6-4.6"/></svg>',
  undo: '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M4 10h10a5 5 0 010 10H9"/><path d="M9 5L4 10l5 5"/></svg>',
  share: '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M12 15V3"/><path d="M7 8l5-5 5 5"/><path d="M5 13v6a2 2 0 002 2h10a2 2 0 002-2v-6"/></svg>',
  checkCircle: '<svg class="icon-svg" viewBox="0 0 24 24" style="stroke-width:1.6;"><circle cx="12" cy="12" r="10"/><path d="M7.5 12.5l3 3 6-6.5"/></svg>',
  building: '<svg class="icon-svg" viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="1"/><path d="M9 8h1M14 8h1M9 12h1M14 12h1M9 16h1M14 16h1"/></svg>',
};

// Paleta cíclica para colorear categorías (barra izquierda de cada producto,
// punto del encabezado de categoría y barras del resumen final). Se asigna
// según la posición de la categoría en CATEGORIES, así el mismo nombre
// siempre tiene el mismo color en toda la app.
function categoryColor(category) {
  const idx = CATEGORIES.indexOf(category);
  const n = idx >= 0 ? idx : 0;
  return `var(--cat-${n % 10})`;
}

/* ---------------- Helpers ---------------- */

function fmtDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' }) +
    ' ' + d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
}

function fmtDateShort(iso) {
  const d = new Date(iso);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

function sanitizeForFilename(str) {
  return String(str).replace(/[\\/:*?"<>|]/g, '').trim();
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// Devuelve el objeto de conteo activo según lo que se está contando ahora (stock o desperdicio)
function activeCounts() {
  if (state.stage === 'envio') return activeEnvio().counts;
  return state.stage === 'desperdicio' ? state.wasteCounts : state.stockCounts;
}

// Datos del envío a la sucursal destino que se está cargando ahora.
// Se crea vacío la primera vez que se elige ese destino.
function activeEnvio() {
  const dest = state.envioDest;
  if (!state.envios) state.envios = {};
  if (!state.envios[dest]) state.envios[dest] = { counts: {}, heladoDetails: {}, boxDetails: {} };
  const e = state.envios[dest];
  if (!e.counts) e.counts = {};
  if (!e.heladoDetails) e.heladoDetails = {};
  if (!e.boxDetails) e.boxDetails = {};
  return e;
}

// Cantidad de productos con cantidad > 0 en un objeto { code: qty }
function countPositive(obj) {
  return Object.values(obj || {}).filter(q => Number(q) > 0).length;
}

// Total de productos enviados sumando todas las sucursales destino
function totalEnvioItems(envios) {
  return Object.values(envios || {}).reduce((sum, e) => sum + countPositive(e && e.counts), 0);
}

// Devuelve el detalle de vasquetas/kg manual activo (solo se usa para HELADO (KG))
// Conteos en curso guardados con el modelo de "vaschetas pesadas" (v40-v43):
// se suman al campo de kg sueltos para no perder nada.
function migrateOldPesadas(st) {
  const fix = (details) => Object.keys(details || {}).forEach(code => {
    const d = details[code];
    if (d && Array.isArray(d.pesadas)) {
      const sum = d.pesadas.reduce((a, n) => a + (Number(n) > 0 ? Number(n) : 0), 0);
      d.manualKg = Math.round(((d.manualKg || 0) + sum) * 1000) / 1000;
      delete d.pesadas;
    }
  });
  fix(st.heladoDetails && st.heladoDetails.stock);
  fix(st.heladoDetails && st.heladoDetails.desperdicio);
  Object.values(st.envios || {}).forEach(e => fix(e && e.heladoDetails));
}

function activeHeladoDetails() {
  if (state.stage === 'envio') return activeEnvio().heladoDetails;
  return state.heladoDetails[state.stage];
}

// Devuelve el detalle de cajas/ud por caja/sueltas activo (para todo lo que no sea helado ni ice pops)
function activeBoxDetails() {
  if (state.stage === 'envio') return activeEnvio().boxDetails;
  return state.boxDetails[state.stage];
}

const ICE_POP_CATEGORIES = ['ICE POPS CLASSIC', 'ICE POPS SIN BAÑO', 'ICE POPS BAÑADOS', 'ICE POPS LUXURY', 'ICE POP DUBAI'];

// Categorías habilitadas para el conteo SEMANAL: solo helado y ice pops.
// El conteo MENSUAL sigue habilitando el listado completo (todas las CATEGORIES).
const SEMANAL_CATEGORIES = ['HELADO (KG)', ...ICE_POP_CATEGORIES];

// Envíos a otras sucursales: el listado se divide en tres partes.
// Siempre se muestra completo (sin importar si el conteo es semanal o mensual),
// porque a otra sucursal se le puede mandar cualquier producto, materia prima o insumo.
const ENVIO_GROUPS = {
  terminados: {
    label: 'Productos terminados',
    icon: '🍦',
    summary: (n) => `${n} terminado${n === 1 ? '' : 's'}`,
    categories: ['HELADO (KG)', ...ICE_POP_CATEGORIES, 'FRASCOS DDL', 'CANNOLIS', 'PASTELERIA'],
  },
  materia: {
    label: 'Materia prima',
    icon: '🧪',
    summary: (n) => `${n} de materia prima`,
    categories: [
      'DULCE DE LECHES', 'FRUTAS', 'LACTEOS', 'INSUMOS PRODUCCION', 'VARIOS PRODUCCION',
      'BARRY CALLEBAUT', 'ICAM', 'SALSAS Y VARIEGATOS BABBI', 'SALSAS Y VARIEGATOS IRCA',
      'SALSAS Y VARIEGATOS MEC 3', 'CITTÀ DEL GELATO', 'LEAGEL', 'COLORANTES',
    ],
  },
  // Todo lo demás (conos, bebidas, café, packaging, limpieza, uniformes, etc.).
  // No lleva lista fija: cualquier categoría que no sea de los otros dos grupos
  // cae acá, así una categoría nueva queda disponible para envíos automáticamente.
  local: {
    label: 'Insumos de local',
    icon: '🛍️',
    summary: (n) => `${n} insumo${n === 1 ? '' : 's'} de local`,
    categories: [],
  },
};
const ENVIO_GROUP_ORDER = ['terminados', 'materia', 'local'];

function envioGroupOf(category) {
  return ENVIO_GROUP_ORDER.find(g => ENVIO_GROUPS[g].categories.includes(category)) || 'local';
}

function isBoxCategory(category) {
  return category !== 'HELADO (KG)' && !ICE_POP_CATEGORIES.includes(category);
}

// Detecta el peso/volumen por unidad (bolsa/cubo/botella) a partir del nombre
// del producto, ej. "BESAME MUCHO 5Kg" -> 5 (kg/ud), "SACCHETTO 500G" -> 0.5 (kg/ud).
// Solo aplica si la unidad declarada del producto es 'Kg' o 'Litro': para esos
// casos, en las categorías de "caja" (Cant. cajas / Ud x caja / Ud sueltas) cada
// unidad contada NO pesa/mide 1 kg/L sino el valor detectado en el nombre, así
// que el total se calcula como (cajas × ud x caja + sueltas) × peso_detectado.
// Si la unidad es 'Unidad' (ingresado por paquete/botella) no se aplica nada.
const UNIT_WEIGHT_REGEX = /(\d+(?:[.,]\d+)?)\s*(kgs?|grs?|g|lts?|ml|l)\b/gi;

function detectUnitWeight(name, unit) {
  if (!name || !unit) return null;
  const u = String(unit).trim().toLowerCase();
  if (u !== 'kg' && u !== 'litro') return null;

  UNIT_WEIGHT_REGEX.lastIndex = 0;
  let match;
  let last = null;
  while ((match = UNIT_WEIGHT_REGEX.exec(name)) !== null) {
    last = match; // nos quedamos con la última coincidencia del nombre
  }
  if (!last) return null;

  const rawValue = parseFloat(last[1].replace(',', '.'));
  if (!isFinite(rawValue) || rawValue <= 0) return null;

  const tok = last[2].toLowerCase();
  const isWeightToken = tok.startsWith('kg') || tok.startsWith('g');
  const isVolumeToken = tok === 'ml' || tok.startsWith('l');

  let value;
  if (u === 'kg') {
    if (!isWeightToken) return null;
    value = tok.startsWith('kg') ? rawValue : rawValue / 1000; // g/gr -> kg
  } else {
    if (!isVolumeToken) return null;
    value = tok === 'ml' ? rawValue / 1000 : rawValue; // ml -> litros
  }

  // Rango razonable para evitar falsos positivos (ej. porcentajes o códigos)
  if (value <= 0 || value > 1000) return null;
  return value;
}

// ¿Este producto se cuenta en esta sucursal?
// - products.js: locations: [...] => el producto existe SOLO en esas sucursales.
// - config.js: hiddenProducts: [...] en la sucursal => esos códigos no se muestran ahí.
function productAvailableAt(p, location) {
  if (Array.isArray(p.locations) && p.locations.length && !p.locations.includes(location)) return false;
  const loc = LOCATIONS.find(l => l.name === location);
  if (loc && Array.isArray(loc.hiddenProducts) && loc.hiddenProducts.some(c => String(c) === String(p.code))) return false;
  return true;
}

// Categorías visibles según el modo de conteo elegido (semanal/mensual).
// Se ocultan las categorías que quedan sin productos en esta sucursal.
function visibleCategories() {
  const base = state.stage === 'envio'
    ? CATEGORIES.filter(c => envioGroupOf(c) === state.envioGroup)
    : (state.mode === 'semanal' ? CATEGORIES.filter(c => SEMANAL_CATEGORIES.includes(c)) : CATEGORIES);
  const prods = productsForMode();
  return base.filter(c => prods.some(p => p.category === c));
}

// Productos habilitados según el modo y la sucursal (para el total del badge, etc.)
function productsForMode() {
  const here = PRODUCTS.filter(p => productAvailableAt(p, state.location));
  if (state.stage === 'envio') return here.filter(p => envioGroupOf(p.category) !== null);
  return state.mode === 'semanal' ? here.filter(p => SEMANAL_CATEGORIES.includes(p.category)) : here;
}

function countedItemsCount() {
  return Object.values(activeCounts()).filter(q => Number(q) > 0).length;
}

function formatQty(n) {
  n = Number(n) || 0;
  // Muestra con coma decimal (estilo AR/ES). Los enteros se muestran sin decimales.
  return String(n).replace('.', ',');
}

function parseQtyInput(value) {
  if (value === null || value === undefined) return 0;
  const normalized = String(value).trim().replace(',', '.');
  const n = parseFloat(normalized);
  return isNaN(n) || n < 0 ? 0 : n;
}

function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) {
    t = document.createElement('div');
    t.className = 'toast';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 1800);
}

/* ---------------- Modo oscuro / claro ---------------- */
const THEME_KEY = 'inv_theme';

function getTheme() {
  return localStorage.getItem(THEME_KEY) || 'light';
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(THEME_KEY, theme);
}

function toggleTheme() {
  applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
  render();
}

function themeToggleButtonHtml() {
  const isDark = getTheme() === 'dark';
  return `<button class="icon-btn" id="themeToggleBtn" title="Cambiar modo">${isDark ? ICONS.sun : ICONS.moon}</button>`;
}

/* ---------------- Vista celular / computadora ---------------- */
const VIEW_KEY = 'inv_view_mode';

function getViewMode() {
  return localStorage.getItem(VIEW_KEY) || 'mobile';
}

function applyViewMode(mode) {
  document.documentElement.setAttribute('data-view', mode);
  localStorage.setItem(VIEW_KEY, mode);
}

function toggleViewMode() {
  applyViewMode(getViewMode() === 'desktop' ? 'mobile' : 'desktop');
  render();
}

function viewToggleButtonHtml() {
  const isDesktop = getViewMode() === 'desktop';
  return `<button class="icon-btn" id="viewToggleBtn" title="Vista celular / computadora">${isDesktop ? ICONS.phone : ICONS.desktop}</button>`;
}

/* ---------------- Render router ---------------- */

function render() {
  if (state.screen === 'login') return renderLogin();
  if (state.screen === 'location') return renderLocation();
  if (state.screen === 'mode') return renderMode();
  if (state.screen === 'changePassword') return renderChangePassword();
  if (state.screen === 'count') return renderCount();
  if (state.screen === 'askWaste') return renderAskWaste();
  if (state.screen === 'envioDest') return renderEnvioDest();
  if (state.screen === 'summary') return renderSummary();
  if (state.screen === 'prices') return renderPrices();
  if (state.screen === 'priceHistory') return renderPriceHistory();
}

/* ---------------- Login screen ---------------- */

const LOGIN_USER = '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/></svg>';
const LOGIN_LOCK = '<svg class="icon-svg" viewBox="0 0 24 24"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/></svg>';
const LOGIN_EYE = '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const LOGIN_EYE_OFF = '<svg class="icon-svg" viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.6 10.6 0 0112 5c6.4 0 10 7 10 7a17 17 0 01-3.2 4.1M6.5 6.6C3.7 8.4 2 12 2 12s3.6 7 10 7c1.7 0 3.2-.4 4.5-1"/><path d="M9.9 9.9a3 3 0 004.2 4.2"/></svg>';

let loginSlideTimer = null;

function renderLogin() {
  // Fotos reales de las sucursales (la de la Fábrica es un banner angosto, no sirve de portada).
  const slides = LOCATIONS.filter(l => l.photo && !/fabrica/i.test(l.photo));
  app.innerHTML = `
    <div class="login">
      <div class="login-bg">
        ${slides.map((l, i) => `
          <div class="login-slide${i === 0 ? ' on' : ''}" style="background-image:url('${escapeHtml(l.photo.replace('loc-', 'hero-'))}')">
            <span class="login-slide-cap">${escapeHtml(l.name)}</span>
          </div>`).join('')}
      </div>
      <div class="login-tools">
        <div class="login-theme" role="group" aria-label="Modo de pantalla">
          <button type="button" id="themeDayBtn" class="${getTheme() === 'dark' ? '' : 'on'}" aria-pressed="${getTheme() !== 'dark'}">${ICONS.sun}Día</button>
          <button type="button" id="themeNightBtn" class="${getTheme() === 'dark' ? 'on' : ''}" aria-pressed="${getTheme() === 'dark'}">${ICONS.moon}Noche</button>
        </div>
        ${viewToggleButtonHtml()}
      </div>
      <div class="login-top">
        <img class="login-logo" src="logo-luccianos.svg" alt="Lucciano’s">
      </div>
      <div class="login-panel">
        <h1 class="login-title">Conteo de inventario</h1>
        <p class="login-sub">Ingresá con tu usuario y contraseña</p>
        <form class="login-form" id="loginForm" novalidate>
          <div class="login-field">
            <span class="login-ico">${LOGIN_USER}</span>
            <input class="login-input" type="text" id="loginUser" placeholder=" "
              autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false">
            <label class="login-label" for="loginUser">Usuario</label>
          </div>
          <div class="login-field">
            <span class="login-ico">${LOGIN_LOCK}</span>
            <input class="login-input" type="password" id="loginPass" placeholder=" " autocomplete="current-password">
            <label class="login-label" for="loginPass">Contraseña</label>
            <button type="button" class="login-eye" id="loginEye" aria-label="Mostrar contraseña">${LOGIN_EYE}</button>
          </div>
          <p class="login-error" id="loginError" role="alert" hidden></p>
          <button class="login-btn" id="loginBtn" type="submit">Ingresar</button>
        </form>
      </div>
    </div>
  `;

  // Las fotos van cambiando solas (si la persona pidió menos movimiento, queda la primera).
  clearInterval(loginSlideTimer);
  const slideEls = [...document.querySelectorAll('.login-slide')];
  const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (slideEls.length > 1 && !reduceMotion) {
    let cur = 0;
    loginSlideTimer = setInterval(() => {
      if (!document.body.contains(slideEls[0])) { clearInterval(loginSlideTimer); return; }
      slideEls[cur].classList.remove('on');
      cur = (cur + 1) % slideEls.length;
      slideEls[cur].classList.add('on');
    }, 4500);
  }

  document.getElementById('themeDayBtn').onclick = () => { applyTheme('light'); render(); };
  document.getElementById('themeNightBtn').onclick = () => { applyTheme('dark'); render(); };
  document.getElementById('viewToggleBtn').onclick = toggleViewMode;

  const form = document.getElementById('loginForm');
  const userInput = document.getElementById('loginUser');
  const passInput = document.getElementById('loginPass');
  const errorEl = document.getElementById('loginError');
  const eyeBtn = document.getElementById('loginEye');

  eyeBtn.onclick = () => {
    const show = passInput.type === 'password';
    passInput.type = show ? 'text' : 'password';
    eyeBtn.innerHTML = show ? LOGIN_EYE_OFF : LOGIN_EYE;
    eyeBtn.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña');
  };

  const clearError = () => { errorEl.hidden = true; };
  userInput.addEventListener('input', clearError);
  passInput.addEventListener('input', clearError);

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const user = userInput.value.trim();
    const pass = passInput.value;
    const found = findUser(user);
    const effectivePass = found ? getEffectivePassword(found.username) : null;
    if (!found || pass !== effectivePass) {
      errorEl.textContent = 'Usuario o contraseña incorrectos. Revisalos e intentá de nuevo.';
      errorEl.hidden = false;
      form.classList.remove('shake');
      void form.offsetWidth; // reinicia la animación
      form.classList.add('shake');
      passInput.focus();
      passInput.select();
      return;
    }
    state.currentUser = found.username;
    saveSession(found.username);
    state.screen = 'location';
    render();
  });
}

/* ---------------- Location picker (home) ---------------- */

function renderLocation() {
  const current = loadCurrent();
  const history = loadHistory();

  let resumeHtml = '';
  if (current && current.location) {
    const nStock = Object.values(current.stockCounts || {}).filter(q => Number(q) > 0).length;
    const nWaste = Object.values(current.wasteCounts || {}).filter(q => Number(q) > 0).length;
    const nEnvios = totalEnvioItems(current.envios);
    const modeLabel = current.mode === 'semanal' ? 'Semanal' : 'Mensual';
    resumeHtml = `
      <div class="resume-card" id="resumeCard">
        <div class="info">
          <b>${escapeHtml(current.location)} · ${modeLabel}</b>
          <span>Conteo en curso · ${nStock} de stock${nWaste ? `, ${nWaste} de desperdicio` : ''}${nEnvios ? `, ${nEnvios} enviados` : ''}</span>
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px;">
          <span class="go" style="display:flex;align-items:center;gap:4px;">Continuar ${ICONS.chevronRight}</span>
          <button id="discardCurrentBtn" style="font-size:11.5px;color:var(--danger);font-weight:700;">Descartar</button>
        </div>
      </div>`;
  }

  const backupHtml = loadBackups().map((bk, i) => {
    const n = countInProgress(bk.data);
    if (n <= 0) return '';
    return `
      <div class="resume-card" data-restore="${i}">
        <div class="info">
          <b>Recuperar conteo · ${escapeHtml(bk.data.location)}</b>
          <span>Se reemplazó o descartó el ${fmtDate(bk.savedAt)} · ${n} productos cargados</span>
        </div>
        <span class="go" style="display:flex;align-items:center;gap:4px;">Recuperar ${ICONS.chevronRight}</span>
      </div>`;
  }).join('');

  let historyHtml = '';
  if (history.length) {
    const canDelete = currentUserCanDelete();
    historyHtml = `
      <div class="section-label">Conteos finalizados</div>
      <div class="history-list">
        ${history.slice(0, 8).map((h, i) => `
          <div class="history-item">
            <div class="info">
              <b>${escapeHtml(h.location)}${h.mode ? ` · ${h.mode === 'semanal' ? 'Semanal' : 'Mensual'}` : ''}</b>
              <span>${fmtDate(h.finishedAt)} · ${h.itemCountStock} stock${h.itemCountWaste ? ` · ${h.itemCountWaste} desperdicio` : ''}${h.itemCountEnvios ? ` · ${h.itemCountEnvios} enviados` : ''} · por ${escapeHtml(h.generatedBy || '—')}</span>
            </div>
            <div style="display:flex;gap:4px;">
              <button data-history-index="${i}">Ver</button>
              ${canDelete ? `<button data-delete-index="${i}" style="color:var(--danger);">Borrar</button>` : ''}
            </div>
          </div>
        `).join('')}
      </div>`;
  } else {
    historyHtml = `<div class="section-label">Conteos finalizados</div><div class="empty-hint">Todavía no hay conteos finalizados.</div>`;
  }

  app.innerHTML = `
    <div class="c-head">
      <div class="c-head-row">
        <img class="c-logo" src="logo-luccianos.svg" alt="Lucciano’s">
        <div class="c-tools">
          ${currentUserCanEditPrices() ? `<button class="icon-btn" id="pricesBtn" title="Precios">💶</button>` : ''}
          <button class="icon-btn" id="changePwBtn" title="Cambiar contraseña">${ICONS.key}</button>
          ${themeToggleButtonHtml()}
          ${viewToggleButtonHtml()}
          <button class="icon-btn" id="logoutBtn" title="Cerrar sesión">${ICONS.logout}</button>
        </div>
      </div>
      <h2 class="c-title">¿Dónde contamos hoy?</h2>
      <p class="c-sub">${escapeHtml(state.currentUser || '')}</p>
    </div>
    <div class="home">
      ${resumeHtml}
      ${backupHtml}
      <button type="button" id="importAvanceBtn" style="font-size:12.5px;font-weight:700;text-decoration:underline;margin:2px 0 10px;">📥 Importar avance (Excel)</button>
      <input type="file" id="importAvanceInput" accept=".xlsx" hidden>
      <div class="loc-list loc-grid">
        ${allowedLocations().map(loc => `
          <button class="loc-item ${loc.photo ? '' : 'no-photo'}" data-loc="${escapeHtml(loc.name)}">
            <div class="loc-bg" ${loc.photo ? `style="background-image:url('${escapeHtml(loc.photo)}')"` : ''}></div>
            ${!loc.photo ? `<div class="loc-building-icon">${ICONS.building}</div>` : ''}
            <div class="loc-overlay"></div>
            <div class="loc-content">
              <span class="loc-name">${escapeHtml(loc.name)}</span>
              <span class="arrow">${ICONS.chevronRight}</span>
            </div>
          </button>
        `).join('')}
      </div>
      ${historyHtml}
      <div class="app-version-tag">Versión ${APP_VERSION}</div>
    </div>
  `;

  const resumeCard = document.getElementById('resumeCard');
  if (resumeCard) {
    resumeCard.onclick = () => {
      state.location = current.location;
      state.mode = current.mode || 'mensual'; // conteos guardados antes de esta versión no tenían modo
      state.stage = current.stage || 'stock';
      state.startedAt = current.startedAt;
      state.stockCounts = current.stockCounts || {};
      state.wasteCounts = current.wasteCounts || {};
      state.wasteNotes = current.wasteNotes || {};
      state.heladoDetails = current.heladoDetails || { stock: {}, desperdicio: {} };
      state.boxDetails = current.boxDetails || { stock: {}, desperdicio: {} };
      state.generalNote = current.generalNote || '';
      state.envios = current.envios || {};
      state.envioDest = current.envioDest || null;
      migrateOldPesadas(state);
      state.envioGroup = 'terminados';
      state.undoStack = [];
      state._finalized = false;
      state.search = '';
      state.activeCategory = 'Todas';
      state.screen = 'count';
      if (state.stage === 'envio' && !state.envioDest) { state.stage = 'stock'; state.screen = 'envioDest'; }
      render();
    };
  }

  document.querySelectorAll('[data-restore]').forEach(card => {
    card.onclick = () => {
      try {
        const list = loadBackups();
        const idx = Number(card.getAttribute('data-restore'));
        const bk = list[idx];
        const cur = loadCurrent();
        const nCur = countInProgress(cur);
        if (nCur > 0 && !confirm(`El conteo en curso actual (${nCur} productos) se va a reemplazar por el recuperado. ¿Seguir? (El actual queda como copia.)`)) return;
        if (nCur > 0) pushBackup(cur);
        const rest = loadBackups().filter(x => x.savedAt !== bk.savedAt);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(bk.data));
        localStorage.setItem(BACKUP_KEY, JSON.stringify(rest));
        toast('Conteo recuperado');
      } catch (e) { toast('No se pudo recuperar'); }
      render();
    };
  });

  const impBtn = document.getElementById('importAvanceBtn');
  const impInput = document.getElementById('importAvanceInput');
  if (impBtn && impInput) {
    impBtn.onclick = () => impInput.click();
    impInput.onchange = () => { const f = impInput.files && impInput.files[0]; impInput.value = ''; if (f) importAvanceFile(f); };
  }

  const discardBtn = document.getElementById('discardCurrentBtn');
  if (discardBtn) {
    discardBtn.onclick = (e) => {
      e.stopPropagation();
      if (confirm('¿Descartar este conteo sin finalizar? Se va a borrar todo lo que se cargó.')) {
        const cur = loadCurrent();
        if (cur) pushBackup(cur);
        clearCurrent();
        toast('Conteo descartado');
        render();
      }
    };
  }

  document.getElementById('changePwBtn').onclick = () => {
    state.screen = 'changePassword';
    render();
  };

  const pricesBtn = document.getElementById('pricesBtn');
  if (pricesBtn) {
    pricesBtn.onclick = () => {
      state.priceSearch = '';
      state.screen = 'prices';
      render();
    };
  }

  document.getElementById('themeToggleBtn').onclick = toggleTheme;
  document.getElementById('viewToggleBtn').onclick = toggleViewMode;

  document.getElementById('logoutBtn').onclick = () => {
    clearSession();
    state.currentUser = null;
    state.screen = 'login';
    render();
  };

  document.querySelectorAll('[data-loc]').forEach(btn => {
    btn.onclick = () => {
      // Si ya hay un conteo en curso de esta sucursal, tocar la foto lo continúa (no empieza uno nuevo).
      const cur = loadCurrent();
      if (cur && cur.location === btn.getAttribute('data-loc') && countInProgress(cur) > 0) {
        const rc = document.getElementById('resumeCard');
        if (rc) { toast('Continuando el conteo en curso'); rc.click(); return; }
      }
      state.location = btn.getAttribute('data-loc');
      state.screen = 'mode';
      render();
    };
  });

  document.querySelectorAll('[data-history-index]').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const idx = Number(btn.getAttribute('data-history-index'));
      const entry = history[idx];
      state.viewingHistoryId = entry;
      state.screen = 'summary';
      render();
    };
  });

  document.querySelectorAll('[data-delete-index]').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const idx = Number(btn.getAttribute('data-delete-index'));
      const entry = history[idx];
      if (confirm(`¿Borrar el conteo de ${entry.location}? Esta acción no se puede deshacer.`)) {
        deleteHistoryEntry(idx);
        toast('Conteo borrado');
        render();
      }
    };
  });
}

/* ---------------- Elegir tipo de conteo: semanal o mensual ---------------- */

function renderMode() {
  const prevSemanal = getPrevStock(state.location, 'semanal');
  const prevMensual = getPrevStock(state.location, 'mensual');

  const prevLineHtml = (prev, label) => prev
    ? `<p class="empty-hint mode-hint">Último conteo ${label.toLowerCase()} de esta sucursal: ${fmtDate(prev.savedAt)}${prev.generatedBy ? ` (por ${escapeHtml(prev.generatedBy)})` : ''}. Vas a poder verlo de referencia mientras contás.</p>`
    : `<p class="empty-hint mode-hint">Todavía no hay un conteo ${label.toLowerCase()} registrado para esta sucursal.</p>`;

  app.innerHTML = `
    <div class="c-head">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
      </div>
      <h2 class="c-title">${escapeHtml(state.location)}</h2>
      <p class="c-sub">¿Qué conteo vas a hacer?</p>
    </div>
    <div class="home mode-home">
      <button class="btn-primary" id="modeSemanalBtn">Semanal<small>Helado + Ice Pops</small></button>
      ${prevLineHtml(prevSemanal, 'Semanal')}
      <button class="btn-secondary" id="modeMensualBtn">Mensual<small>Todo el listado</small></button>
      ${prevLineHtml(prevMensual, 'Mensual')}
    </div>
  `;

  document.getElementById('backBtn').onclick = () => { state.screen = 'location'; render(); };

  const startMode = (mode) => {
    // Si hay un conteo en curso con datos, empezar uno nuevo lo pisa: avisamos y dejamos copia.
    const cur = loadCurrent();
    const nCur = countInProgress(cur);
    if (nCur > 0) {
      const ok = confirm(`¡Ojo! Hay un conteo en curso de ${cur.location} (${cur.mode === 'semanal' ? 'Semanal' : 'Mensual'}) con ${nCur} productos cargados.\n\nSi empezás uno nuevo, se reemplaza. (Queda una copia para recuperarlo desde la pantalla principal.)\n\nAceptar = empezar uno nuevo\nCancelar = volver y usar "Continuar"`);
      if (!ok) { state.screen = 'location'; render(); return; }
      pushBackup(cur);
    }
    state.mode = mode;
    state.stage = 'stock';
    state.startedAt = new Date().toISOString();
    state.stockCounts = {};
    state.wasteCounts = {};
    state.wasteNotes = {};
    state.heladoDetails = { stock: {}, desperdicio: {} };
    state.boxDetails = { stock: {}, desperdicio: {} };
    state.generalNote = '';
    state.envios = {};
    state.envioDest = null;
    state.envioGroup = 'terminados';
    state._finalized = false;
    state.undoStack = [];
    state.search = '';
    state.activeCategory = 'Todas';
    saveCurrent();
    state.screen = 'count';
    render();
  };

  document.getElementById('modeSemanalBtn').onclick = () => startMode('semanal');
  document.getElementById('modeMensualBtn').onclick = () => startMode('mensual');
}

/* ---------------- Cambiar contraseña ---------------- */

function renderChangePassword() {
  app.innerHTML = `
    <div class="c-head">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        
      </div>
      <h2 class="c-title">Cambiar contraseña</h2>
      <p class="c-sub">${escapeHtml(state.currentUser)} · solo cambia tu clave en este celular</p>
    </div>
    <div class="home">
      <div class="pw-fields">
        <input type="password" id="pwCurrent" placeholder="Contraseña actual" autocomplete="current-password">
        <input type="password" id="pwNew" placeholder="Contraseña nueva" autocomplete="new-password">
        <input type="password" id="pwConfirm" placeholder="Repetir contraseña nueva" autocomplete="new-password">
      </div>
      <button class="btn-primary" id="pwSaveBtn">Guardar nueva contraseña</button>
      <p class="empty-hint">
        Como la app no tiene servidor propio, este cambio queda guardado
        solo en este celular. Si entrás desde otro dispositivo vas a necesitar
        la contraseña original hasta que la cambies ahí también.
      </p>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => { state.screen = 'location'; render(); };

  document.getElementById('pwSaveBtn').onclick = () => {
    const current = document.getElementById('pwCurrent').value;
    const next = document.getElementById('pwNew').value;
    const confirmPw = document.getElementById('pwConfirm').value;

    const effective = getEffectivePassword(state.currentUser);
    if (current !== effective) {
      toast('La contraseña actual no es correcta');
      return;
    }
    if (!next || next.length < 4) {
      toast('La contraseña nueva debe tener al menos 4 caracteres');
      return;
    }
    if (next !== confirmPw) {
      toast('Las contraseñas nuevas no coinciden');
      return;
    }
    setPasswordOverride(state.currentUser, next);
    toast('Contraseña actualizada en este celular');
    state.screen = 'location';
    render();
  };
}

/* ---------------- Count screen (usado para stock y para desperdicio) ---------------- */

function getFilteredProducts() {
  const term = state.search.trim().toLowerCase();
  return productsForMode().filter(p => {
    if (state.stage === 'envio' && envioGroupOf(p.category) !== state.envioGroup) return false;
    if (state.activeCategory !== 'Todas' && p.category !== state.activeCategory) return false;
    if (!term) return true;
    return p.name.toLowerCase().includes(term) || String(p.code).includes(term);
  });
}

function buildProductListHtml(filtered) {
  const counts = activeCounts();
  const isWaste = state.stage === 'desperdicio';
  // Solo mostramos referencia de stock previo durante el conteo de Stock
  // (no tiene sentido para Desperdicio), comparando sucursal + modo actual.
  const prevStock = (state.stage === 'stock' && getPrevStock(state.location, state.mode)) || null;
  const prevQty = (code) => {
    if (!prevStock) return null;
    const v = Number(prevStock.stockCounts[code] || 0);
    return v > 0 ? v : null;
  };
  const prevHintHtml = (code, unit) => {
    const v = prevQty(code);
    return v !== null ? `<span class="prev-hint">Antes: ${formatQty(v)}${unit ? ' ' + escapeHtml(unit) : ''}</span>` : '';
  };
  const grouped = {};
  filtered.forEach(p => {
    if (!grouped[p.category]) grouped[p.category] = [];
    grouped[p.category].push(p);
  });
  if (grouped['HELADO (KG)']) {
    grouped['HELADO (KG)'].sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  if (filtered.length === 0) {
    return `<div class="no-results">No se encontraron productos.</div>`;
  }
  let listHtml = '';
  CATEGORIES.forEach(cat => {
    if (!grouped[cat]) return;
    const catColor = categoryColor(cat);
    listHtml += `<div class="cat-heading"><span class="cat-dot" style="--cat-color:${catColor}"></span>${escapeHtml(cat)}</div>`;
    grouped[cat].forEach(p => {
      const qty = counts[p.code] || 0;
      const isHelado = p.category === 'HELADO (KG)';
      const rowStyle = `style="--cat-color:${categoryColor(p.category)}"`;

      if (isHelado) {
        const detail = activeHeladoDetails()[p.code] || { vasquetas: 0, pesoProm: 0, manualKg: 0 };
        // En Madrid/Málaga el peso prom. viene fijo desde products.js (avgWeight)
        // y no se puede tocar. Excepción: si ese producto todavía no tiene
        // avgWeight cargado, se deja editable para no trabar el conteo.
        const bloqueaPeso = pesoHeladoBloqueado(state.location) && (p.avgWeight !== null && p.avgWeight !== undefined);
        const pesoProm = bloqueaPeso ? Number(p.avgWeight) : (detail.pesoProm || 0);
        const subtotal = (detail.vasquetas || 0) * pesoProm;
        const sinPesoAvisoHtml = (pesoHeladoBloqueado(state.location) && !bloqueaPeso)
          ? `<span class="helado-warn">⚠ Sin peso cargado, ingresalo a mano</span>` : '';
        listHtml += `
          <div class="product-row ${qty > 0 ? 'counted' : ''} ${highQtyClass(p.code, qty)}" data-row="${p.code}" ${rowStyle}>
            <div class="product-info">
              <div class="code">#${p.code} · Kg</div>
              <div class="name">${escapeHtml(p.name)}</div>
              ${prevQty(p.code) !== null ? `<button type="button" class="prev-hint prev-copy" data-prevcopy="${p.code}" data-prevval="${prevQty(p.code)}">Antes: ${formatQty(prevQty(p.code))} kg · tocá para copiar</button>` : ''}
            </div>
          </div>
          <div class="helado-controls" data-helado-wrap="${p.code}">
            <div class="helado-field">
              <span class="helado-label">Cant. vasquetas</span>
              <input type="text" inputmode="numeric" class="helado-input" data-vasq="${p.code}" value="${detail.vasquetas || ''}" placeholder="0">
            </div>
            <div class="helado-field">
              <span class="helado-label">Peso prom. (kg)</span>
              <input type="text" inputmode="decimal" class="helado-input${bloqueaPeso ? ' helado-input-locked' : ''}" data-pesoprom="${p.code}" value="${pesoProm ? formatQty(pesoProm) : ''}" placeholder="Ej: 3,4" ${bloqueaPeso ? 'readonly title="Peso precargado para Madrid/Málaga/Valencia, no editable"' : ''}>
              ${sinPesoAvisoHtml}
            </div>
            <div class="helado-eq">= ${formatQty(subtotal)} kg</div>
            <div class="helado-field">
              <span class="helado-label">Kg manual</span>
              <input type="text" inputmode="decimal" class="helado-input" data-manualkg="${p.code}" value="${detail.manualKg ? formatQty(detail.manualKg) : ''}" placeholder="0">
            </div>
            <div class="helado-total">Total: <b data-total-label="${p.code}">${formatQty(qty)} kg</b></div>
          </div>`;
        return;
      }

      const isBox = isBoxCategory(p.category);
      if (isBox) {
        const detail = activeBoxDetails()[p.code] || { cajas: 0, udXCaja: 0, sueltas: 0, manualWeight: 0, manualExtra: 0 };
        const subtotal = (detail.cajas || 0) * (detail.udXCaja || 0);
        const unitLabel = String(p.unit || '').toLowerCase();
        const uw = detectUnitWeight(p.name, p.unit);
        const isKgOrLitro = unitLabel === 'kg' || unitLabel === 'litro';
        // Si no se detectó peso/volumen en el nombre pero la unidad es Kg o Litro,
        // se permite ingresar a mano el peso/volumen POR UNIDAD (ej. productos a
        // granel sin tamaño fijo en el nombre).
        const allowManualWeight = !uw && isKgOrLitro;
        const effectiveWeight = uw || (detail.manualWeight > 0 ? detail.manualWeight : null);
        const eqLabel = effectiveWeight
          ? `= ${formatQty(subtotal)} ud (× ${formatQty(effectiveWeight)} ${unitLabel}/ud)`
          : `= ${formatQty(subtotal)} ud`;
        const manualWeightFieldHtml = allowManualWeight ? `
            <div class="helado-field">
              <span class="helado-label">Peso/Litros por ud (manual)</span>
              <input type="text" inputmode="decimal" class="helado-input" data-boxweight="${p.code}" value="${detail.manualWeight ? formatQty(detail.manualWeight) : ''}" placeholder="Ej: 2,5">
            </div>` : '';
        // Para todo producto en Kg/Litro (tenga o no peso por unidad detectado/cargado)
        // se permite sumar a mano kg/litros sueltos: sirve para un item abierto/parcial,
        // ej. un balde de 6,5kg del que queda un resto de 3kg. Esto se SUMA directo al
        // total, sin multiplicar por cajas.
        const manualExtraFieldHtml = isKgOrLitro ? `
            <div class="helado-field">
              <span class="helado-label">${unitLabel === 'litro' ? 'Litros' : 'Kg'} sueltos (a mano)</span>
              <input type="text" inputmode="decimal" class="helado-input" data-manualextra="${p.code}" value="${detail.manualExtra ? formatQty(detail.manualExtra) : ''}" placeholder="Ej: 3" title="Se suma directo al total, para items abiertos o parciales">
            </div>` : '';
        listHtml += `
          <div class="product-row ${qty > 0 ? 'counted' : ''} ${highQtyClass(p.code, qty)}" data-row="${p.code}" ${rowStyle}>
            <div class="product-info">
              <div class="code">#${p.code} · ${escapeHtml(p.unit)}${effectiveWeight ? ` · ${formatQty(effectiveWeight)} ${unitLabel}/ud` : ''}</div>
              <div class="name">${escapeHtml(p.name)}</div>
              ${prevHintHtml(p.code, p.unit)}
            </div>
          </div>
          <div class="helado-controls" data-box-wrap="${p.code}">
            <div class="helado-field">
              <span class="helado-label">Cant. cajas</span>
              <input type="text" inputmode="numeric" class="helado-input" data-cajas="${p.code}" value="${detail.cajas || ''}" placeholder="0">
            </div>
            <div class="helado-field">
              <span class="helado-label">Ud x caja</span>
              <input type="text" inputmode="numeric" class="helado-input" data-udxcaja="${p.code}" value="${detail.udXCaja || ''}" placeholder="0">
            </div>
            <div class="helado-eq">${eqLabel}</div>
            <div class="helado-field">
              <span class="helado-label">Ud sueltas</span>
              <input type="text" inputmode="decimal" class="helado-input" data-sueltas="${p.code}" value="${detail.sueltas ? formatQty(detail.sueltas) : ''}" placeholder="0">
            </div>
            ${manualWeightFieldHtml}
            ${manualExtraFieldHtml}
            <div class="helado-total">Total: <b data-total-label="${p.code}">${formatQty(qty)} ${escapeHtml(p.unit)}</b></div>
          </div>`;
        return;
      }

      const noteHtml = isWaste ? `
        <div class="waste-note-wrap" data-note-wrap="${p.code}">
          <input type="text" class="waste-note-input" placeholder="Motivo del desperdicio (opcional)"
            value="${escapeHtml(state.wasteNotes[p.code] || '')}" data-note="${p.code}">
        </div>` : '';
      listHtml += `
        <div class="product-row ${qty > 0 ? 'counted' : ''} ${highQtyClass(p.code, qty)}" data-row="${p.code}" ${rowStyle}>
          <div class="product-info">
            <div class="code">#${p.code} · ${escapeHtml(p.unit)}</div>
            <div class="name">${escapeHtml(p.name)}</div>
            ${prevHintHtml(p.code, p.unit)}
          </div>
          <div class="qty-controls">
            <button class="qty-btn minus" data-minus="${p.code}">−</button>
            <input class="qty-input" type="text" inputmode="decimal" value="${formatQty(qty)}" data-qty="${p.code}">
            <button class="qty-btn plus" data-plus="${p.code}">+</button>
          </div>
        </div>
        ${noteHtml}`;
    });
  });
  return listHtml;
}

function renderCount() {
  const filtered = getFilteredProducts();
  const counted = countedItemsCount();
  const listHtml = buildProductListHtml(filtered);
  const isWaste = state.stage === 'desperdicio';
  const isEnvio = state.stage === 'envio';
  const stageLabel = isEnvio ? 'Envío a otra sucursal' : (isWaste ? 'Contando Desperdicio' : 'Contando Stock');
  const envioGroupToggleHtml = isEnvio ? `
      <div class="chips" id="envioGroupChips" style="margin-bottom:6px;">
        ${ENVIO_GROUP_ORDER.map(g => {
          const n = PRODUCTS.filter(p => envioGroupOf(p.category) === g && Number(activeCounts()[p.code] || 0) > 0).length;
          return `<button class="chip ${state.envioGroup === g ? 'active' : ''}" data-envio-group="${g}">${ENVIO_GROUPS[g].icon} ${ENVIO_GROUPS[g].label}${n ? ` (${n})` : ''}</button>`;
        }).join('')}
      </div>` : '';

  app.innerHTML = `
    <div class="c-head c-head-count">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        <span style="display:flex;align-items:center;gap:8px;"><button class="icon-btn" id="draftShareBtn" title="Enviar avance (copia de seguridad del conteo)" style="width:auto;padding:0 10px;font-size:12px;font-weight:700;">💾 Enviar avance</button><span class="badge">${counted}/${productsForMode().length}</span></span>
      </div>
      <h2 class="c-title">${escapeHtml(state.location)}${isEnvio ? ` → ${escapeHtml(state.envioDest)}` : ''}</h2>
      <p class="c-sub">${state.mode === 'semanal' ? 'Semanal' : 'Mensual'} · ${stageLabel} · se guarda solo</p>
    </div>
    <div class="count-controls">
      <div class="progress-track"><div class="progress-fill" style="width:${productsForMode().length ? Math.round(counted / productsForMode().length * 100) : 0}%"></div></div>
      <div class="search-wrap">
        <span class="icon">${ICONS.search}</span>
        <input type="text" id="searchInput" placeholder="Buscar producto o código..." value="${escapeHtml(state.search)}">
      </div>
      ${envioGroupToggleHtml}
      <div class="chips" id="chips">
        <button class="chip ${state.activeCategory === 'Todas' ? 'active' : ''}" data-cat="Todas">Todas</button>
        ${visibleCategories().map(c => `<button class="chip ${state.activeCategory === c ? 'active' : ''}" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join('')}
      </div>
    </div>
    <div class="product-list">${listHtml}</div>
    <div class="footer-bar">
      <button class="qty-btn" id="undoBtn" title="Deshacer último cambio" style="width:44px;height:44px;flex:none;">${ICONS.undo}</button>
      <span class="count-pill">${counted} contados</span>
      <button class="btn-primary" id="finishBtn">${isEnvio ? 'Listo con este envío' : (isWaste ? 'Finalizar desperdicio' : 'Finalizar conteo')}</button>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => {
    if (isEnvio) { state.screen = 'envioDest'; }
    else if (isWaste) { state.screen = 'askWaste'; }
    else { state.screen = 'location'; }
    render();
  };

  const envioGroupChips = document.getElementById('envioGroupChips');
  if (envioGroupChips) {
    envioGroupChips.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-envio-group]');
      if (!btn) return;
      state.envioGroup = btn.getAttribute('data-envio-group');
      state.activeCategory = 'Todas';
      render();
    });
  }

  const searchInput = document.getElementById('searchInput');
  searchInput.oninput = (e) => {
    state.search = e.target.value;
    renderCountListOnly();
  };

  document.getElementById('chips').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cat]');
    if (!btn) return;
    state.activeCategory = btn.getAttribute('data-cat');
    // Solo actualizamos las clases activas y la lista de productos:
    // NO llamamos a render() completo para no perder el scroll de la página.
    document.querySelectorAll('#chips .chip').forEach(c => c.classList.toggle('active', c === btn));
    // Acompañamos el scroll horizontal de los chips hacia el elegido.
    btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    renderCountListOnly();
  });

  attachCountRowHandlers();

  document.getElementById('undoBtn').onclick = () => undoLastChange();
  document.getElementById('draftShareBtn').onclick = () => {
    const data = {
      location: state.location, mode: state.mode, draft: true,
      stockCounts: state.stockCounts, wasteCounts: state.wasteCounts, wasteNotes: state.wasteNotes,
      heladoDetails: state.heladoDetails,
      envios: state.envios, generalNote: state.generalNote,
      finishedAt: new Date().toISOString(), generatedBy: state.currentUser,
      backup: {
        location: state.location, mode: state.mode, stage: state.stage, startedAt: state.startedAt,
        stockCounts: state.stockCounts, wasteCounts: state.wasteCounts, wasteNotes: state.wasteNotes,
        heladoDetails: state.heladoDetails, boxDetails: state.boxDetails, generalNote: state.generalNote,
        envios: state.envios, envioDest: state.envioDest,
      },
    };
    const stockItems = PRODUCTS.filter(p => Number(data.stockCounts[p.code] || 0) > 0).map(p => ({ ...p, qty: data.stockCounts[p.code] }));
    const wasteItems = PRODUCTS.filter(p => Number(data.wasteCounts[p.code] || 0) > 0).map(p => ({ ...p, qty: data.wasteCounts[p.code], note: (data.wasteNotes || {})[p.code] || '' }));
    if (!stockItems.length && !wasteItems.length) { toast('Todavía no cargaste nada para enviar.'); return; }
    shareCount(data, stockItems, wasteItems, true, buildEnvioItems(data.envios));
  };

  document.getElementById('finishBtn').onclick = () => {
    if (isEnvio) {
      // Si no se cargó nada para esta sucursal, simplemente se vuelve a la lista
      // de destinos (no queda un envío vacío registrado).
      if (countedItemsCount() === 0 && state.envios) delete state.envios[state.envioDest];
    } else if (countedItemsCount() === 0) {
      toast('Contá al menos un producto antes de finalizar');
      return;
    }
    const proceed = () => {
      if (isEnvio) {
        saveCurrent();
        state.screen = 'envioDest';
      } else if (isWaste) {
        state.screen = 'envioDest';
      } else {
        state.screen = 'askWaste';
      }
      render();
    };
    // Valores naranja (muy por encima de lo habitual): hay que confirmarlos.
    const high = highQtyItems();
    if (high.length) showHighQtyModal(high, proceed);
    else proceed();
  };
}

// Actualiza el badge del header, la pastilla del footer y la barra de
// progreso, sin volver a dibujar toda la pantalla.
function updateProgressUI() {
  const counted = countedItemsCount();
  const total = productsForMode().length;
  const badge = document.querySelector('.badge');
  if (badge) badge.textContent = `${counted}/${total}`;
  const pill = document.querySelector('.count-pill');
  if (pill) pill.textContent = `${counted} contados`;
  const fill = document.querySelector('.progress-fill');
  if (fill) fill.style.width = `${total ? Math.round(counted / total * 100) : 0}%`;
}

// Re-render only the product list + badge/footer, without touching the
// search input, the chips bar or the page scroll position.
function renderCountListOnly() {
  const filtered = getFilteredProducts();
  document.querySelector('.product-list').innerHTML = buildProductListHtml(filtered);
  updateProgressUI();
  attachCountRowHandlers();
}

function attachCountRowHandlers() {
  document.querySelectorAll('[data-minus]').forEach(btn => {
    btn.onclick = () => changeQty(btn.getAttribute('data-minus'), -1);
  });
  document.querySelectorAll('[data-plus]').forEach(btn => {
    btn.onclick = () => changeQty(btn.getAttribute('data-plus'), 1);
  });
  document.querySelectorAll('[data-qty]').forEach(input => {
    input.onchange = (e) => setQty(input.getAttribute('data-qty'), e.target.value, e.target);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-note]').forEach(input => {
    input.onchange = (e) => {
      const code = input.getAttribute('data-note');
      state.wasteNotes[code] = e.target.value;
      saveCurrent();
    };
  });
  document.querySelectorAll('[data-prevcopy]').forEach(btn => {
    btn.onclick = () => copyPrevHelado(btn.getAttribute('data-prevcopy'), Number(btn.getAttribute('data-prevval')));
  });
  document.querySelectorAll('[data-vasq]').forEach(input => {
    input.onchange = (e) => updateHeladoRow(input.getAttribute('data-vasq'), 'vasquetas', e.target.value);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-pesoprom]').forEach(input => {
    input.onchange = (e) => updateHeladoRow(input.getAttribute('data-pesoprom'), 'pesoProm', e.target.value, e.target);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-manualkg]').forEach(input => {
    input.onchange = (e) => updateHeladoRow(input.getAttribute('data-manualkg'), 'manualKg', e.target.value, e.target);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-cajas]').forEach(input => {
    input.onchange = (e) => updateBoxRow(input.getAttribute('data-cajas'), 'cajas', e.target.value);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-udxcaja]').forEach(input => {
    input.onchange = (e) => updateBoxRow(input.getAttribute('data-udxcaja'), 'udXCaja', e.target.value);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-sueltas]').forEach(input => {
    input.onchange = (e) => updateBoxRow(input.getAttribute('data-sueltas'), 'sueltas', e.target.value);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-boxweight]').forEach(input => {
    input.onchange = (e) => updateBoxRow(input.getAttribute('data-boxweight'), 'manualWeight', e.target.value);
    input.onfocus = (e) => e.target.select();
  });
  document.querySelectorAll('[data-manualextra]').forEach(input => {
    input.onchange = (e) => updateBoxRow(input.getAttribute('data-manualextra'), 'manualExtra', e.target.value, e.target);
    input.onfocus = (e) => e.target.select();
  });
}

// Umbrales usados para detectar que alguien anotó el peso tal como lo
// muestra la balanza (gramos, ej. 3484) en un campo que espera kg (3,484).
/* ---------------- Valores sospechosamente altos ---------------- */

// Límite "razonable" para un producto en la sucursal actual (ver QTY_LIMITS).
function qtyLimitFor(code) {
  const p = getBaseProduct(code);
  if (!p) return Infinity;
  const kind = state.location === FABRICA_NAME ? 'fabrica' : 'local';
  const cat = QTY_LIMITS.byCategory[p.category];
  const unit = QTY_LIMITS.byUnit[String(p.unit).toLowerCase()];
  const lim = cat || unit || QTY_LIMITS.default;
  return lim[kind];
}
// Helado: se marca si una vaschetta pesa demasiado o hay una cantidad absurda de vaschetas.
function heladoAlto(code) {
  const d = activeHeladoDetails()[code];
  if (!d) return false;
  return Number(d.pesoProm) > HELADO_PESADA_MAX_KG || Number(d.vasquetas) > HELADO_VASQUETAS_MAX;
}
function isHighQty(code, qty) {
  const p = getBaseProduct(code);
  if (p && p.category === 'HELADO (KG)') return heladoAlto(code);
  return Number(qty) > qtyLimitFor(code);
}
function highQtyClass(code, qty) {
  return isHighQty(code, qty) ? 'qty-high' : '';
}
function setHighQtyClass(code, qty) {
  const row = document.querySelector(`[data-row="${code}"]`);
  if (row) row.classList.toggle('qty-high', isHighQty(code, qty));
}
// Productos del conteo actual (stock, desperdicio o envío) que pasan el límite.
function highQtyItems() {
  const counts = activeCounts();
  const items = [];
  Object.keys(counts).forEach(code => {
    const qty = Number(counts[code]) || 0;
    if (qty > 0 && isHighQty(code, qty)) {
      const p = getBaseProduct(code);
      const isHelado = p && p.category === 'HELADO (KG)';
      items.push({
        code, qty, name: p ? p.name : code, unit: p ? p.unit : '',
        detail: isHelado ? (() => { const d = activeHeladoDetails()[code] || {}; return `${d.vasquetas || 0} vaschetas × ${formatQty(d.pesoProm || 0)} kg (total del sabor: ${formatQty(qty)} kg)`; })() : '',
      });
    }
  });
  return items;
}

// Cartel al finalizar: pregunta por cada valor naranja. Hay que marcar cada uno
// como correcto para seguir; "Corregir" vuelve al conteo y lleva a ese producto.
function showHighQtyModal(items, onContinue) {
  const old = document.getElementById('highQtyModal');
  if (old) old.remove();
  const ok = {};
  const modal = document.createElement('div');
  modal.id = 'highQtyModal';
  modal.className = 'hq-overlay';
  const rows = items.map(it => `
    <div class="hq-item" data-hq="${it.code}">
      <div class="hq-info">
        <div class="hq-name">${escapeHtml(it.name)}</div>
        <div class="hq-qty">${it.detail ? escapeHtml(it.detail) : `${Number(it.qty).toLocaleString('es-ES')} ${escapeHtml(String(it.unit).toLowerCase())}`}</div>
      </div>
      <div class="hq-actions">
        <button class="hq-btn hq-fix" data-hq-fix="${it.code}">Corregir</button>
        <button class="hq-btn hq-ok" data-hq-ok="${it.code}">Es correcto</button>
      </div>
    </div>`).join('');
  modal.innerHTML = `
    <div class="hq-card" role="dialog" aria-modal="true">
      <h3>¿Estás seguro de estos valores?</h3>
      <p>Son mucho más altos que lo habitual. Confirmá cada uno o corregilo antes de enviar.</p>
      <div class="hq-list">${rows}</div>
      <div class="hq-footer">
        <button class="btn-secondary" id="hqCancel">Volver al conteo</button>
        <button class="btn-primary" id="hqContinue" disabled>Continuar</button>
      </div>
    </div>`;
  document.body.appendChild(modal);

  const refresh = () => {
    const all = items.every(it => ok[it.code]);
    modal.querySelector('#hqContinue').disabled = !all;
  };
  modal.addEventListener('click', (e) => {
    const okBtn = e.target.closest('[data-hq-ok]');
    if (okBtn) {
      const code = okBtn.getAttribute('data-hq-ok');
      ok[code] = !ok[code];
      okBtn.closest('.hq-item').classList.toggle('confirmed', !!ok[code]);
      okBtn.textContent = ok[code] ? 'Confirmado ✓' : 'Es correcto';
      refresh();
      return;
    }
    const fixBtn = e.target.closest('[data-hq-fix]');
    if (fixBtn) {
      const code = fixBtn.getAttribute('data-hq-fix');
      modal.remove();
      state.search = '';
      state.activeCategory = 'Todas';
      render();
      const row = document.querySelector(`[data-row="${code}"]`);
      if (row) {
        row.scrollIntoView({ block: 'center' });
        const input = row.querySelector('[data-qty]');
        if (input) { input.focus(); input.select(); }
      }
    }
  });
  modal.querySelector('#hqCancel').onclick = () => modal.remove();
  modal.querySelector('#hqContinue').onclick = () => { modal.remove(); onContinue(); };
}

// Ninguna vasqueta pesa 30kg y es rarísimo tener 200kg sueltos de un mismo
// sabor, así que un valor por encima de eso casi siempre es "faltó la coma".
const PESO_PROM_MAX_KG = 30;
const MANUAL_KG_MAX_KG = 200;

// Si el valor parece estar en gramos (balanza) en vez de kg, ofrece
// corregirlo dividiendo por 1000. Acepta = usa el valor corregido;
// Cancelar = respeta lo que la persona tipeó, tal cual.
function confirmGramsToKg(value, campoLabel) {
  const corregido = Math.round((value / 1000) * 1000) / 1000;
  const ok = confirm(
    `Anotaste ${formatQty(value)} kg en ${campoLabel}, un valor muy alto.\n\n` +
    `¿Tipeaste el número de la balanza en gramos? Si es así, tocá Aceptar para usar ${formatQty(corregido)} kg.\n\n` +
    `Cancelar = mantener ${formatQty(value)} kg tal cual lo escribiste.`
  );
  return ok ? corregido : value;
}

// Copia los kg del conteo anterior ("Antes") a "Kg manual" de ese sabor.
function copyPrevHelado(code, kg) {
  if (!(kg > 0)) return;
  const details = activeHeladoDetails();
  const cur = details[code];
  const hay = (activeCounts()[code] || 0) > 0;
  if (hay && !confirm(`Este sabor ya tiene ${formatQty(activeCounts()[code])} kg cargados. ¿Reemplazarlos por ${formatQty(kg)} kg del conteo anterior?`)) return;
  const wrap = document.querySelector(`[data-helado-wrap="${code}"]`);
  const vasq = wrap && wrap.querySelector(`[data-vasq="${code}"]`);
  if (vasq) vasq.value = '';
  if (cur) cur.vasquetas = 0;
  updateHeladoRow(code, 'vasquetas', '0');
  const mk = wrap && wrap.querySelector(`[data-manualkg="${code}"]`);
  updateHeladoRow(code, 'manualKg', String(kg).replace('.', ','), mk);
}

function updateHeladoRow(code, field, rawValue, inputEl) {
  const product = PRODUCTS.find(p => String(p.code) === String(code));
  const bloqueaPeso = pesoHeladoBloqueado(state.location) && !!(product && product.avgWeight !== null && product.avgWeight !== undefined);
  // El input de "Peso prom." queda readonly en Madrid/Málaga, pero por las
  // dudas (ej. algún dato viejo en localStorage) nunca se acepta una edición
  // manual mientras esté bloqueado.
  if (field === 'pesoProm' && bloqueaPeso) return;

  const details = activeHeladoDetails();
  const current = details[code] || { vasquetas: 0, pesoProm: 0, manualKg: 0 };
  let value = field === 'vasquetas'
    ? Math.max(0, Math.round(parseQtyInput(rawValue)))
    : Math.max(0, parseQtyInput(rawValue));

  if (field === 'pesoProm' && value > PESO_PROM_MAX_KG) {
    value = confirmGramsToKg(value, 'el peso promedio de la vasqueta');
  } else if (field === 'manualKg' && value > MANUAL_KG_MAX_KG) {
    value = confirmGramsToKg(value, 'el kg manual');
  }
  if (inputEl) inputEl.value = formatQty(value);

  current[field] = value;
  // Si el peso está bloqueado para esta sucursal, siempre se guarda el
  // avgWeight del producto, sin importar qué campo se tocó (vasquetas o kg manual).
  if (bloqueaPeso) current.pesoProm = Number(product.avgWeight);
  details[code] = current;

  const total = (current.vasquetas || 0) * (current.pesoProm || 0) + (current.manualKg || 0);
  activeCounts()[code] = total;
  saveCurrent();

  const row = document.querySelector(`[data-row="${code}"]`);
  if (row) row.classList.toggle('counted', total > 0);
  setHighQtyClass(code, total);
  const wrap = document.querySelector(`[data-helado-wrap="${code}"]`);
  if (wrap) {
    const eq = wrap.querySelector('.helado-eq');
    if (eq) eq.textContent = `= ${formatQty((current.vasquetas || 0) * (current.pesoProm || 0))} kg`;
    const totalLabel = wrap.querySelector(`[data-total-label="${code}"]`);
    if (totalLabel) totalLabel.textContent = `${formatQty(total)} kg`;
  }
  updateProgressUI();
}

function updateBoxRow(code, field, rawValue, inputEl) {
  const details = activeBoxDetails();
  const current = details[code] || { cajas: 0, udXCaja: 0, sueltas: 0, manualWeight: 0, manualExtra: 0 };
  let value = (field === 'sueltas' || field === 'manualWeight' || field === 'manualExtra')
    ? Math.max(0, parseQtyInput(rawValue))
    : Math.max(0, Math.round(parseQtyInput(rawValue)));

  // Mismo resguardo que en Helado: si alguien tipea el peso en gramos (balanza)
  // en el campo de kg/litros sueltos a mano, ofrecemos corregirlo.
  if (field === 'manualExtra' && value > MANUAL_KG_MAX_KG) {
    value = confirmGramsToKg(value, 'los kg/litros sueltos a mano');
  }
  if (inputEl) inputEl.value = formatQty(value);

  current[field] = value;
  details[code] = current;

  const product = PRODUCTS.find(p => String(p.code) === String(code));
  const unit = (product && product.unit) || 'ud';
  const uw = product ? detectUnitWeight(product.name, product.unit) : null;
  // Si no hay peso/volumen detectado en el nombre, se usa el que ingresó manualmente
  // (solo disponible para productos con unidad Kg o Litro sin tamaño fijo en el nombre).
  const effectiveWeight = uw || (current.manualWeight > 0 ? current.manualWeight : null);

  const subtotalUd = (current.cajas || 0) * (current.udXCaja || 0) + (current.sueltas || 0);
  // Los kg/litros sueltos "a mano" se suman directo al total, sin multiplicar por
  // cajas: sirven para cargar un item abierto/parcial (ej. un balde que no llegó al peso estándar).
  const total = (effectiveWeight ? subtotalUd * effectiveWeight : subtotalUd) + (current.manualExtra || 0);
  activeCounts()[code] = total;
  saveCurrent();

  const row = document.querySelector(`[data-row="${code}"]`);
  if (row) row.classList.toggle('counted', total > 0);
  setHighQtyClass(code, total);
  const wrap = document.querySelector(`[data-box-wrap="${code}"]`);
  if (wrap) {
    const eq = wrap.querySelector('.helado-eq');
    if (eq) {
      const subtotalBoxes = (current.cajas || 0) * (current.udXCaja || 0);
      eq.textContent = effectiveWeight
        ? `= ${formatQty(subtotalBoxes)} ud (× ${formatQty(effectiveWeight)} ${String(unit).toLowerCase()}/ud)`
        : `= ${formatQty(subtotalBoxes)} ud`;
    }
    const totalLabel = wrap.querySelector(`[data-total-label="${code}"]`);
    if (totalLabel) totalLabel.textContent = `${formatQty(total)} ${unit}`;
  }
  updateProgressUI();
}

function pushUndo(code, prevValue) {
  state.undoStack.push({ stage: state.stage, dest: state.envioDest, code, prevValue });
  if (state.undoStack.length > 20) state.undoStack.shift();
}

function undoLastChange() {
  const last = state.undoStack.pop();
  if (!last || last.stage !== state.stage || (state.stage === 'envio' && last.dest !== state.envioDest)) {
    toast('No hay nada para deshacer');
    return;
  }
  activeCounts()[last.code] = last.prevValue;
  saveCurrent();
  updateRowUI(last.code, last.prevValue);
  toast('Cambio deshecho');
}

function changeQty(code, delta) {
  const counts = activeCounts();
  const current = Number(counts[code] || 0);
  let next = current + delta;
  if (next < 0) next = 0;
  pushUndo(code, current);
  counts[code] = next;
  saveCurrent();
  updateRowUI(code, next);
}

function setQty(code, value, inputEl) {
  const counts = activeCounts();
  const prev = Number(counts[code] || 0);
  let n = parseQtyInput(value);

  const product = getBaseProduct(code);
  if (product && String(product.unit).toLowerCase() === 'kg' && n > MANUAL_KG_MAX_KG) {
    n = confirmGramsToKg(n, `"${product.name}"`);
  }
  if (inputEl) inputEl.value = formatQty(n);

  pushUndo(code, prev);
  counts[code] = n;
  saveCurrent();
  updateRowUI(code, n);
}

function updateRowUI(code, qty) {
  const row = document.querySelector(`[data-row="${code}"]`);
  if (!row) return;
  row.classList.toggle('counted', qty > 0);
  row.classList.toggle('qty-high', isHighQty(code, qty));
  const input = row.querySelector('[data-qty]');
  if (input && document.activeElement !== input) input.value = formatQty(qty);
  updateProgressUI();
}

/* ---------------- ¿Tuviste desperdicios? ---------------- */

function renderAskWaste() {
  const nStock = countPositive(state.stockCounts);
  const hasNote = !!(state.generalNote && state.generalNote.trim());
  app.innerHTML = `
    <div class="c-head">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        
      </div>
      <h2 class="c-title">¿Tuviste desperdicios?</h2>
      <p class="c-sub">${escapeHtml(state.location)} · ya contaste ${nStock} producto${nStock === 1 ? '' : 's'} de stock</p>
    </div>
    <div class="home">
      <button class="btn-primary" id="wasteYes">Sí, contar desperdicio</button>
      <button class="btn-secondary" id="wasteNo">No, seguir</button>

      <div class="note-question">
        <p class="note-question-label">¿Hay alguna nota?</p>
        <div class="note-toggle">
          <button type="button" class="chip${hasNote ? ' active' : ''}" id="noteYesBtn">Sí</button>
          <button type="button" class="chip${hasNote ? '' : ' active'}" id="noteNoBtn">No</button>
        </div>
        <textarea id="generalNoteInput" class="note-textarea" placeholder="Escribí lo que quieras..." style="display:${hasNote ? 'block' : 'none'};">${escapeHtml(state.generalNote || '')}</textarea>
      </div>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => { state.screen = 'count'; state.stage = 'stock'; render(); };

  const noteTextarea = document.getElementById('generalNoteInput');
  const noteYesBtn = document.getElementById('noteYesBtn');
  const noteNoBtn = document.getElementById('noteNoBtn');
  noteYesBtn.onclick = () => {
    noteYesBtn.classList.add('active');
    noteNoBtn.classList.remove('active');
    noteTextarea.style.display = 'block';
    noteTextarea.focus();
  };
  noteNoBtn.onclick = () => {
    noteNoBtn.classList.add('active');
    noteYesBtn.classList.remove('active');
    noteTextarea.style.display = 'none';
    noteTextarea.value = '';
    state.generalNote = '';
    saveCurrent();
  };
  noteTextarea.onchange = (e) => {
    state.generalNote = e.target.value;
    saveCurrent();
  };

  document.getElementById('wasteYes').onclick = () => {
    state.stage = 'desperdicio';
    state.undoStack = [];
    state.search = '';
    state.activeCategory = 'Todas';
    saveCurrent();
    state.screen = 'count';
    render();
  };

  document.getElementById('wasteNo').onclick = () => {
    state.screen = 'envioDest';
    render();
  };
}

/* ---------------- Envíos a otras sucursales ----------------
   Después del stock (y del desperdicio, si hubo) se pregunta si se
   mandó mercadería a otras sucursales. Se elige la sucursal destino y
   se carga lo enviado, separado en Productos terminados y Materia prima.
   Se pueden cargar envíos a varias sucursales; cada una queda por separado. */

function renderEnvioDest() {
  if (!state.envios) state.envios = {};
  const destinos = LOCATIONS.filter(l => l.name !== state.location);
  const nTotal = totalEnvioItems(state.envios);

  const destRow = (loc) => {
    const e = state.envios[loc.name];
    const n = countPositive(e && e.counts);
    const byGroup = ENVIO_GROUP_ORDER.map(g => {
      const c = PRODUCTS.filter(p => envioGroupOf(p.category) === g && Number(((e && e.counts) || {})[p.code] || 0) > 0).length;
      return c ? ENVIO_GROUPS[g].summary(c) : '';
    }).filter(Boolean).join(' · ');
    return `
      <div class="history-item">
        <div class="info">
          <b>${n ? '✅ ' : ''}${escapeHtml(loc.name)}</b>
          <span>${n ? byGroup : 'Sin envío cargado'}</span>
        </div>
        <div style="display:flex;gap:4px;">
          <button data-envio-dest="${escapeHtml(loc.name)}">${n ? 'Editar' : 'Cargar'}</button>
          ${n ? `<button data-envio-clear="${escapeHtml(loc.name)}" style="color:var(--danger);">Quitar</button>` : ''}
        </div>
      </div>`;
  };

  app.innerHTML = `
    <div class="c-head">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        
      </div>
      <h2 class="c-title">¿Hiciste envíos a otras sucursales?</h2>
      <p class="c-sub">${escapeHtml(state.location)} · cargá productos terminados, materia prima e insumos de local</p>
    </div>
    <div class="home">
      <div class="section-label">Sucursal destino</div>
      <div class="history-list">${destinos.map(destRow).join('')}</div>
      <div style="margin-top:18px;">
        <button class="btn-primary" id="envioDoneBtn">${nTotal ? 'Listo, generar Excel' : 'No hubo envíos, generar Excel'}</button>
      </div>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => {
    state.stage = 'stock';
    state.screen = 'askWaste';
    render();
  };

  document.querySelectorAll('[data-envio-dest]').forEach(btn => {
    btn.onclick = () => {
      state.envioDest = btn.getAttribute('data-envio-dest');
      state.stage = 'envio';
      activeEnvio();
      const e = state.envios[state.envioDest];
      // Arrancamos en el primer grupo que ya tenga algo cargado (o en terminados si no hay nada).
      state.envioGroup = ENVIO_GROUP_ORDER.find(g =>
        PRODUCTS.some(p => envioGroupOf(p.category) === g && Number(e.counts[p.code] || 0) > 0)) || 'terminados';
      state.undoStack = [];
      state.search = '';
      state.activeCategory = 'Todas';
      saveCurrent();
      state.screen = 'count';
      render();
    };
  });

  document.querySelectorAll('[data-envio-clear]').forEach(btn => {
    btn.onclick = () => {
      const dest = btn.getAttribute('data-envio-clear');
      if (confirm(`¿Quitar todo el envío cargado para ${dest}?`)) {
        delete state.envios[dest];
        saveCurrent();
        toast('Envío quitado');
        render();
      }
    };
  });

  document.getElementById('envioDoneBtn').onclick = () => {
    state.screen = 'summary';
    state.viewingHistoryId = null;
    render();
  };
}

/* ---------------- Summary screen ---------------- */

// Arma la lista plana de productos enviados: una fila por producto y destino,
// ordenada por sucursal destino, después terminados/materia prima y categoría.
function buildEnvioItems(envios) {
  const out = [];
  const destOrder = LOCATIONS.map(l => l.name);
  Object.keys(envios || {})
    .sort((a, b) => destOrder.indexOf(a) - destOrder.indexOf(b))
    .forEach(dest => {
      const counts = (envios[dest] && envios[dest].counts) || {};
      const items = PRODUCTS
        .filter(p => Number(counts[p.code] || 0) > 0)
        .map(p => ({ ...p, qty: counts[p.code], destino: dest, grupo: envioGroupOf(p.category) || 'terminados' }));
      items.sort((a, b) =>
        (ENVIO_GROUP_ORDER.indexOf(a.grupo) - ENVIO_GROUP_ORDER.indexOf(b.grupo)) ||
        (CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category)));
      out.push(...items);
    });
  return out;
}

// Precio con el que se valúa un conteo. Los conteos finalizados guardan el precio
// que regía ese día (data.prices); así no cambian cuando se actualiza la lista.
// Los conteos viejos (sin precios guardados) y los que están en curso usan el vigente.
function priceForData(data, code) {
  if (data && data.prices) {
    const v = data.prices[code];
    return v === undefined || v === null ? null : Number(v);
  }
  return getEffectivePrice(code, priceFieldForLocation(data.location));
}

function snapshotPrices(data) {
  const field = priceFieldForLocation(data.location);
  const codes = new Set();
  [data.stockCounts, data.wasteCounts].forEach(c => Object.keys(c || {}).forEach(k => { if (Number(c[k]) > 0) codes.add(k); }));
  Object.values(data.envios || {}).forEach(e => Object.keys((e && e.counts) || {}).forEach(k => { if (Number(e.counts[k]) > 0) codes.add(k); }));
  const out = {};
  codes.forEach(k => {
    const p = getEffectivePrice(k, field);
    if (p !== null) out[k] = p;
  });
  return out;
}

function renderSummary() {
  const isHistory = !!state.viewingHistoryId;
  const data = isHistory
    ? state.viewingHistoryId
    : {
        location: state.location,
        mode: state.mode,
        stockCounts: state.stockCounts,
        wasteCounts: state.wasteCounts,
        wasteNotes: state.wasteNotes,
        heladoDetails: state.heladoDetails,
        envios: state.envios,
        generalNote: state.generalNote,
        finishedAt: new Date().toISOString(),
        generatedBy: state.currentUser,
      };

  const stockItems = PRODUCTS
    .filter(p => Number((data.stockCounts || {})[p.code] || 0) > 0)
    .map(p => ({ ...p, qty: data.stockCounts[p.code] }));
  const wasteItems = PRODUCTS
    .filter(p => Number((data.wasteCounts || {})[p.code] || 0) > 0)
    .map(p => ({ ...p, qty: data.wasteCounts[p.code], note: (data.wasteNotes || {})[p.code] || '' }));

  const envioItems = buildEnvioItems(data.envios);
  const hasEnvios = envioItems.length > 0;

  const totalStockUnits = stockItems.reduce((sum, p) => sum + Number(p.qty), 0);
  const hasWaste = wasteItems.length > 0;

  const valorize = (items) => items.reduce((sum, p) => {
    const price = priceForData(data, p.code);
    return price === null ? sum : sum + Number(p.qty) * price;
  }, 0);
  const fmtMoney = (n) => `${n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
  const totalStockValue = valorize(stockItems);
  const missingStockPrices = stockItems.filter(p => priceForData(data, p.code) === null).length;

  function buildCategorySummary(items) {
    const totals = {}; // key: "categoria||unidad" -> total
    items.forEach(p => {
      const key = p.category + '||' + p.unit;
      totals[key] = (totals[key] || 0) + Number(p.qty);
    });
    return Object.keys(totals).map(key => {
      const [category, unit] = key.split('||');
      return { category, unit, total: totals[key] };
    }).sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category));
  }

  const buildCategorySummaryHtml = (items) => {
    const cats = buildCategorySummary(items);
    if (!cats.length) return '';
    const maxTotal = Math.max(...cats.map(c => c.total), 1);
    return `<div class="cat-chart">${cats.map(c => {
      const color = categoryColor(c.category);
      const pct = Math.max(4, Math.round(c.total / maxTotal * 100));
      return `
      <div class="cat-bar-row">
        <div class="cat-bar-top">
          <span class="cat-name"><span class="cat-dot" style="--cat-color:${color}"></span>${escapeHtml(c.category)}</span>
          <span class="cat-total">${formatQty(c.total)} ${escapeHtml(c.unit)}</span>
        </div>
        <div class="cat-bar-track"><div class="cat-bar-fill" style="width:${pct}%;--cat-color:${color}"></div></div>
      </div>`;
    }).join('')}</div>`;
  };

  const buildRows = (items, withNotes) => items.map(p => `
    <div class="summary-row">
      <div class="name">${escapeHtml(p.name)}<span class="cat">#${p.code} · ${escapeHtml(p.category)} · ${escapeHtml(p.unit)}${withNotes && p.note ? ` · Motivo: ${escapeHtml(p.note)}` : ''}</span></div>
      <div class="qty">${formatQty(p.qty)}</div>
    </div>
  `).join('');

  const wasteBlockHtml = hasWaste ? `
    <div class="section-label" style="margin-top:18px;">Desperdicio — resumen por categoría</div>
    ${buildCategorySummaryHtml(wasteItems)}
    <div class="section-label">Desperdicio — detalle</div>
    <div class="summary-table">${buildRows(wasteItems, true)}</div>
  ` : '';

  const envioDests = [...new Set(envioItems.map(p => p.destino))];
  const enviosBlockHtml = hasEnvios ? `
    <div class="section-label" style="margin-top:18px;">🚚 Envíos a otras sucursales</div>
    ${envioDests.map(dest => {
      const items = envioItems.filter(p => p.destino === dest);
      return `
      <div class="section-label" style="margin-top:10px;">→ ${escapeHtml(dest)} · ${items.length} producto${items.length === 1 ? '' : 's'} · ${fmtMoney(valorize(items))}</div>
      ${ENVIO_GROUP_ORDER.map(g => {
        const gi = items.filter(p => p.grupo === g);
        if (!gi.length) return '';
        return `<div class="empty-hint" style="text-align:left;margin:6px 0 4px;font-weight:700;">${ENVIO_GROUPS[g].label}</div>
          <div class="summary-table">${buildRows(gi, false)}</div>`;
      }).join('')}`;
    }).join('')}
  ` : '';

  app.innerHTML = `
    <div class="c-head">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        
      </div>
      <h2 class="c-title">${escapeHtml(data.location)}</h2>
      <p class="c-sub">${data.mode === 'semanal' ? 'Conteo semanal' : 'Conteo mensual'} · ${fmtDate(data.finishedAt)} · por ${escapeHtml(data.generatedBy || '—')}</p>
    </div>
    <div class="summary">
      ${data.generalNote && data.generalNote.trim() ? `
      <div class="note-summary-block">
        <div class="section-label">Nota</div>
        <p class="note-summary-text">${escapeHtml(data.generalNote)}</p>
      </div>` : ''}
      <div class="summary-stats">
        <div class="stat-card"><div class="num">${stockItems.length}</div><div class="lbl">Productos (Stock)</div></div>
        <div class="stat-card"><div class="num">${totalStockUnits}</div><div class="lbl">Unidades (Stock)</div></div>
      </div>
      <div class="stat-card" style="margin-bottom:10px;">
        <div class="num">${fmtMoney(totalStockValue)}</div>
        <div class="lbl">Valor total (Stock) · ${priceLabelForLocation(data.location)}</div>
      </div>
      ${isHistory && !data.prices ? `<div class="empty-hint">Este conteo es anterior a la versión que guarda los precios: se valúa con el precio vigente hoy, no con el de su fecha.</div>` : ''}
      ${missingStockPrices > 0 ? `<div class="empty-hint" style="color:var(--danger);">⚠ ${missingStockPrices} producto(s) contado(s) todavía no tienen precio cargado, no se incluyen en el valor total.</div>` : ''}
      <div class="section-label">Stock — resumen por categoría</div>
      ${buildCategorySummaryHtml(stockItems)}
      <div class="section-label">Stock — detalle</div>
      <div class="summary-table">${buildRows(stockItems, false) || '<div class="empty-hint">No hay productos contados.</div>'}</div>
      ${wasteBlockHtml}
      ${enviosBlockHtml}
    </div>
    <div class="footer-bar">
      ${isHistory ? '' : '<button class="btn-secondary" id="editBtn" style="flex:1;">Seguir contando</button>'}
      <button class="btn-primary" id="shareBtn" style="flex:1;display:flex;align-items:center;justify-content:center;gap:8px;">${ICONS.share} Compartir</button>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => {
    if (isHistory) { state.viewingHistoryId = null; state.screen = 'location'; }
    else { state.screen = 'envioDest'; }
    render();
  };

  const editBtn = document.getElementById('editBtn');
  if (editBtn) editBtn.onclick = () => {
    state.search = '';
    state.activeCategory = 'Todas';
    state.screen = 'count';
    state.stage = hasWaste ? 'desperdicio' : 'stock';
    render();
  };

  document.getElementById('shareBtn').onclick = () => shareCount(data, stockItems, wasteItems, isHistory, envioItems);
}

/* ---- Avance con respaldo completo ----
   El Excel "AVANCE" lleva una hoja oculta con todo el estado del conteo (vaschetas, cajas,
   notas, envíos...), así se puede restaurar exacto con "Importar avance". */
const BACKUP_SHEET = '_respaldo';
const BACKUP_MARK = 'LCSTOCK-RESPALDO-v1';
function addBackupSheet(wb, backup) {
  const ws = wb.addWorksheet(BACKUP_SHEET);
  ws.state = 'hidden';
  ws.getCell('A1').value = BACKUP_MARK;
  const json = JSON.stringify(backup);
  const CH = 30000;
  for (let i = 0, r = 2; i < json.length; i += CH, r++) ws.getCell('A' + r).value = json.slice(i, i + CH);
}
async function importAvanceFile(file) {
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await file.arrayBuffer());
    const ws = wb.getWorksheet(BACKUP_SHEET);
    if (!ws || ws.getCell('A1').value !== BACKUP_MARK) { toast('Ese Excel no es un "AVANCE" generado por la app.'); return; }
    let json = '';
    for (let r = 2; ws.getCell('A' + r).value; r++) json += String(ws.getCell('A' + r).value);
    const data = JSON.parse(json);
    if (!data || !data.location || !data.stockCounts) { toast('El archivo está dañado.'); return; }
    const cur = loadCurrent();
    const nCur = countInProgress(cur);
    const nNew = countInProgress(data);
    if (!confirm(`Se va a restaurar el conteo de ${data.location} (${data.mode === 'semanal' ? 'Semanal' : 'Mensual'}) con ${nNew} productos cargados.` + (nCur > 0 ? `\n\nEl conteo en curso actual (${nCur} productos) queda como copia de seguridad.` : ''))) return;
    if (nCur > 0) pushBackup(cur);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    toast('Avance restaurado');
    state.screen = 'location';
    render();
  } catch (e) {
    toast('No se pudo leer el archivo.');
  }
}

async function shareCount(data, stockItems, wasteItems, isHistory, envioItems) {
  envioItems = envioItems || [];
  const loc = sanitizeForFilename(data.location);
  const dateStr = fmtDateShort(data.finishedAt);
  const modeLabel = data.mode === 'semanal' ? 'Semanal' : 'Mensual';
  const filename = `${data.draft ? 'AVANCE - ' : ''}Stock ${modeLabel} - ${loc} - ${dateStr}.xlsx`;

  let shared = false;

  if (typeof ExcelJS === 'undefined' || typeof buildStockWorkbook === 'undefined') {
    toast('La app todavía está terminando de cargar. Esperá unos segundos y probá de nuevo.');
    return;
  }

  try {
    // El formato del Excel (Resumen, Stock, Desperdicio y Envíos) se arma en excel-export.js.
    // Valorización: Madrid/Málaga usan Precio 1, las sucursales de BCN (incluida
    // la Fábrica BCN) usan Precio 2. Si a algún producto todavía no se le cargó
    // precio, queda marcado "sin precio" y no suma al total.
    const wb = buildStockWorkbook(data, stockItems, wasteItems, envioItems, {
      ExcelJS,
      categories: CATEGORIES,
      priceOf: (p) => priceForData(data, p.code),
      priceLabel: priceLabelForLocation(data.location),
      fmtDate,
      envioGroupLabel: (g) => ENVIO_GROUPS[g].label,
    });
    if (data.draft && data.backup) addBackupSheet(wb, data.backup);
    const wbout = await wb.xlsx.writeBuffer();
    const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const file = new File([blob], filename, { type: blob.type });

    let usedShare = false;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          title: filename,
          text: `Conteo ${modeLabel} de ${data.location} (Stock${wasteItems.length ? ' + Desperdicio' : ''}${envioItems.length ? ' + Envíos' : ''}) · Generado por ${data.generatedBy || '—'}`,
          files: [file],
        });
        usedShare = true;
      } catch (shareErr) {
        // Si la persona cancela el menú de compartir, no insistimos con la descarga.
        if (shareErr && shareErr.name === 'AbortError') { return; }
        // Cualquier otro error del share (falla del sistema, sin apps compatibles,
        // navegador de escritorio que dice que sí pero no puede, etc.) -> descargamos directo.
      }
    }
    if (!usedShare) {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast('Se descargó el Excel a tu dispositivo (no se pudo compartir directo).');
    }
    shared = true;
  } catch (err) {
    if (err && err.name === 'AbortError') { return; }
    toast('No se pudo generar el Excel. Probá de nuevo.');
    return;
  }

  if (shared && !isHistory) {
    finalizeIfNeeded(data);
    toast('Conteo finalizado');
    state.screen = 'location';
    render();
  }
}

function finalizeIfNeeded(data) {
  if (state._finalized) return;
  state._finalized = true;
  saveHistory({
    location: data.location,
    mode: state.mode,
    finishedAt: data.finishedAt,
    generatedBy: data.generatedBy,
    wasteNotes: state.wasteNotes,
    heladoDetails: state.heladoDetails,
    boxDetails: state.boxDetails,
    generalNote: state.generalNote,
    prices: snapshotPrices(data), // precio de cada producto al momento de finalizar
    stockCounts: data.stockCounts,
    wasteCounts: data.wasteCounts,
    envios: data.envios || {},
    itemCountEnvios: totalEnvioItems(data.envios),
    itemCountStock: Object.values(data.stockCounts || {}).filter(q => Number(q) > 0).length,
    itemCountWaste: Object.values(data.wasteCounts || {}).filter(q => Number(q) > 0).length,
  });
  // Guardamos este stock como referencia ("registro de stock previo") para
  // la próxima vez que se haga un conteo del mismo tipo en esta sucursal.
  savePrevStock(data.location, state.mode, data.stockCounts, data.finishedAt, data.generatedBy);
  clearCurrent();
}

/* ---------------- Precios (solo batodesrets) ----------------
   Pantalla para ver y editar Precio 1 (Madrid/Málaga/Valencia) y Precio 2 (BCN) de
   cada producto. Los cambios se guardan como "override" en este celular y
   quedan anotados en un historial (también local). Para que el precio
   nuevo llegue a TODOS los celulares hay que descargar el products.js
   actualizado desde acá y subirlo a GitHub. */

// Buffer en memoria con lo que se va tipeando en los inputs de precio,
// independiente del filtro de búsqueda (así no se pierde nada al filtrar).
let priceEditsBuffer = {};

function parsePriceInput(value) {
  if (value === null || value === undefined) return undefined; // sin cambios
  const trimmed = String(value).trim();
  if (trimmed === '') return undefined; // vacío = no tocar ese precio
  const n = parseFloat(trimmed.replace(',', '.'));
  if (isNaN(n) || n < 0) return undefined;
  return Math.round(n * 1000) / 1000;
}

function getPricesFilteredProducts() {
  const term = state.priceSearch.trim().toLowerCase();
  if (!term) return PRODUCTS;
  return PRODUCTS.filter(p => p.name.toLowerCase().includes(term) || String(p.code).includes(term));
}

function buildPriceListHtml(filtered) {
  if (filtered.length === 0) return `<div class="no-results">No se encontraron productos.</div>`;
  const grouped = {};
  filtered.forEach(p => { (grouped[p.category] = grouped[p.category] || []).push(p); });
  let html = '';
  CATEGORIES.forEach(cat => {
    if (!grouped[cat]) return;
    html += `<div class="cat-heading"><span class="cat-dot" style="--cat-color:${categoryColor(cat)}"></span>${escapeHtml(cat)}</div>`;
    grouped[cat].forEach(p => {
      const buffered = priceEditsBuffer[p.code] || {};
      const eff1 = getEffectivePrice(p.code, 'price1');
      const eff2 = getEffectivePrice(p.code, 'price2');
      const val1 = buffered.price1 !== undefined ? buffered.price1 : (eff1 !== null ? formatQty(eff1) : '');
      const val2 = buffered.price2 !== undefined ? buffered.price2 : (eff2 !== null ? formatQty(eff2) : '');
      const missingBoth = eff1 === null && eff2 === null;
      html += `
        <div class="product-row" style="--cat-color:${categoryColor(p.category)}">
          <div class="product-info">
            <div class="code">#${p.code} · ${escapeHtml(p.unit)}</div>
            <div class="name">${escapeHtml(p.name)}</div>
            ${missingBoth ? `<span class="prev-hint" style="color:var(--danger);">Sin precio cargado</span>` : ''}
          </div>
        </div>
        <div class="helado-controls">
          <div class="helado-field">
            <span class="helado-label">Precio 1 (Madrid/Málaga/Valencia)</span>
            <input type="text" inputmode="decimal" class="helado-input" data-price1="${p.code}" value="${escapeHtml(String(val1))}" placeholder="0,00">
          </div>
          <div class="helado-field">
            <span class="helado-label">Precio 2 (BCN)</span>
            <input type="text" inputmode="decimal" class="helado-input" data-price2="${p.code}" value="${escapeHtml(String(val2))}" placeholder="0,00">
          </div>
        </div>`;
    });
  });
  return html;
}

function attachPriceRowHandlers() {
  document.querySelectorAll('[data-price1]').forEach(inp => {
    inp.oninput = (e) => {
      const code = inp.getAttribute('data-price1');
      priceEditsBuffer[code] = priceEditsBuffer[code] || {};
      priceEditsBuffer[code].price1 = e.target.value;
    };
  });
  document.querySelectorAll('[data-price2]').forEach(inp => {
    inp.oninput = (e) => {
      const code = inp.getAttribute('data-price2');
      priceEditsBuffer[code] = priceEditsBuffer[code] || {};
      priceEditsBuffer[code].price2 = e.target.value;
    };
  });
}

function renderPricesListOnly() {
  const listEl = document.querySelector('.product-list');
  if (!listEl) return;
  listEl.innerHTML = buildPriceListHtml(getPricesFilteredProducts());
  attachPriceRowHandlers();
}

function renderPrices() {
  if (!currentUserCanEditPrices()) { state.screen = 'location'; render(); return; }
  priceEditsBuffer = {};
  const missing = PRODUCTS.filter(p => getEffectivePrice(p.code, 'price1') === null && getEffectivePrice(p.code, 'price2') === null).length;

  app.innerHTML = `
    <div class="c-head c-head-count">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        <button class="icon-btn" id="priceHistoryBtn" title="Historial de cambios">${ICONS.history || '🕘'}</button>
      </div>
      <h2 class="c-title">Precios</h2>
      <p class="c-sub">Precio 1 = Madrid, Málaga, Valencia · Precio 2 = BCN</p>
    </div>
    <div class="count-controls">
      <div class="search-wrap">
        <span class="icon">${ICONS.search}</span>
        <input type="text" id="priceSearchInput" placeholder="Buscar producto o código..." value="${escapeHtml(state.priceSearch)}">
      </div>
      ${missing > 0 ? `<div class="empty-hint" style="color:var(--danger);">⚠ ${missing} producto(s) sin ningún precio cargado todavía.</div>` : ''}
    </div>
    <div class="product-list">${buildPriceListHtml(getPricesFilteredProducts())}</div>
    <div class="footer-bar">
      <button class="btn-secondary" id="downloadProductsBtn" style="flex:1;">Descargar products.js</button>
      <button class="btn-primary" id="saveAllPricesBtn" style="flex:1;">Guardar cambios</button>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => { state.screen = 'location'; render(); };
  document.getElementById('priceHistoryBtn').onclick = () => { state.screen = 'priceHistory'; render(); };

  const searchInput = document.getElementById('priceSearchInput');
  searchInput.oninput = (e) => {
    state.priceSearch = e.target.value;
    renderPricesListOnly();
  };

  attachPriceRowHandlers();

  document.getElementById('downloadProductsBtn').onclick = () => downloadUpdatedProductsJs();
  document.getElementById('saveAllPricesBtn').onclick = () => saveAllPriceEdits();
}

function saveAllPriceEdits() {
  const overrides = loadPriceOverrides();
  const historyEntries = [];
  let changedCount = 0;

  Object.keys(priceEditsBuffer).forEach(codeStr => {
    const code = Number(codeStr);
    const edit = priceEditsBuffer[codeStr];
    const base = getBaseProduct(code);
    if (!base) return;
    ['price1', 'price2'].forEach(field => {
      if (!(field in edit)) return;
      const parsed = parsePriceInput(edit[field]);
      if (parsed === undefined) return;
      const oldVal = getEffectivePrice(code, field);
      if (oldVal !== null && Math.abs(oldVal - parsed) < 0.0005) return; // no cambió en los hechos
      if (!overrides[code]) overrides[code] = {};
      overrides[code][field] = parsed;
      changedCount++;
      historyEntries.push({
        code,
        name: base.name,
        field,
        oldValue: oldVal,
        newValue: parsed,
        user: state.currentUser,
        at: new Date().toISOString(),
      });
    });
  });

  if (changedCount === 0) {
    toast('No hay cambios de precio para guardar.');
    return;
  }

  savePriceOverrides(overrides);
  addPriceHistoryEntries(historyEntries);
  priceEditsBuffer = {};
  toast(`Se guardaron ${changedCount} cambio(s) en este celular. No te olvides de descargar products.js y subirlo a GitHub para que lleguen a todos.`);
  renderPrices();
}

// Reconstruye products.js completo (mismo formato que el original) con los
// precios efectivos actuales (base + overrides de este celular), listo para
// subir a GitHub y que el precio nuevo llegue a todos los celulares.
function buildProductsJsFileText() {
  const overrides = loadPriceOverrides();
  const autogenCount = PRODUCTS.filter(p => p.code >= 90001).length;
  const lines = [];
  lines.push('// Listado de productos - generado desde Listado_productos_Stock.xlsx');
  lines.push('// Pestañas usadas: Productos terminados, Pasteleria, VARIOS');
  lines.push(`// Total productos: ${PRODUCTS.length}  |  Códigos autogenerados (90001+): ${autogenCount}`);
  lines.push('//');
  lines.push('// price1 = precio de venta en Madrid y Málaga · price2 = precio de venta en BCN');
  lines.push(`// products.js actualizado desde la pantalla de Precios por ${state.currentUser || '—'} · ${fmtDate(new Date().toISOString())}`);
  lines.push('const PRODUCTS = [');
  PRODUCTS.forEach(p => {
    const ov = overrides[p.code] || {};
    const price1 = ov.price1 !== undefined ? ov.price1 : p.price1;
    const price2 = ov.price2 !== undefined ? ov.price2 : p.price2;
    const nameEsc = String(p.name).replace(/'/g, "\\'");
    const avgW = (p.avgWeight === null || p.avgWeight === undefined) ? 'null' : p.avgWeight;
    const p1s = (price1 === null || price1 === undefined) ? 'null' : price1;
    const p2s = (price2 === null || price2 === undefined) ? 'null' : price2;
    const locs = (Array.isArray(p.locations) && p.locations.length)
      ? `, locations: [${p.locations.map(l => `'${String(l).replace(/'/g, "\\'")}'`).join(', ')}]` : '';
    lines.push(`  { code: ${p.code}, name: '${nameEsc}', category: '${p.category}', unit: '${p.unit}', avgWeight: ${avgW}, price1: ${p1s}, price2: ${p2s}${locs} },`);
  });
  lines.push('];');
  lines.push('');
  lines.push('const CATEGORIES = [');
  CATEGORIES.forEach(c => lines.push(`  '${String(c).replace(/'/g, "\\'")}',`));
  lines.push('];');
  lines.push('');
  lines.push("if (typeof module !== 'undefined') { module.exports = { PRODUCTS, CATEGORIES }; }");
  return lines.join('\n');
}

function downloadUpdatedProductsJs() {
  const text = buildProductsJsFileText();
  const blob = new Blob([text], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'products.js';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast('Se descargó products.js. Subilo a GitHub (upload/main) para que el precio nuevo llegue a todos los celulares.');
}

function renderPriceHistory() {
  if (!currentUserCanEditPrices()) { state.screen = 'location'; render(); return; }
  const hist = loadPriceHistory();
  const rows = hist.map(h => `
    <div class="history-item">
      <div class="info">
        <b>${escapeHtml(h.name)} <span style="color:var(--ink-soft);font-weight:400;">#${h.code}</span></b>
        <span>${h.field === 'price1' ? 'Precio 1 (Madrid/Málaga/Valencia)' : 'Precio 2 (BCN)'} · ${h.oldValue === null || h.oldValue === undefined ? 'sin precio' : formatQty(h.oldValue)} → <b>${formatQty(h.newValue)}</b> · ${escapeHtml(h.user || '—')} · ${fmtDate(h.at)}</span>
      </div>
    </div>
  `).join('');

  app.innerHTML = `
    <div class="c-head c-head-count">
      <div class="c-head-row">
        <button class="icon-btn" id="backBtn" aria-label="Volver">${ICONS.chevronLeft}</button>
        
      </div>
      <h2 class="c-title">Historial de precios</h2>
      <p class="c-sub">Cambios registrados en este celular</p>
    </div>
    <div class="home">
      ${hist.length ? `<div class="history-list">${rows}</div>` : `<div class="empty-hint">Todavía no se registraron cambios de precio en este celular.</div>`}
    </div>
    <div class="footer-bar">
      <button class="btn-primary" id="downloadHistoryBtn" style="flex:1;" ${hist.length ? '' : 'disabled'}>Descargar historial (Excel)</button>
    </div>
  `;

  document.getElementById('backBtn').onclick = () => { state.screen = 'prices'; render(); };
  const dlBtn = document.getElementById('downloadHistoryBtn');
  if (hist.length) dlBtn.onclick = () => downloadPriceHistoryExcel(hist);
}

function downloadPriceHistoryExcel(hist) {
  if (typeof XLSX === 'undefined') {
    toast('La app todavía está terminando de cargar. Esperá unos segundos y probá de nuevo.');
    return;
  }
  const header = ['Fecha', 'Usuario', 'Código', 'Producto', 'Lista de precio', 'Valor anterior', 'Valor nuevo'];
  const rows = hist.map(h => [
    fmtDate(h.at), h.user || '—', h.code, h.name,
    h.field === 'price1' ? 'Precio 1 (Madrid/Málaga/Valencia)' : 'Precio 2 (BCN)',
    (h.oldValue === null || h.oldValue === undefined) ? '' : h.oldValue,
    h.newValue,
  ]);
  const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
  ws['!cols'] = [{ wch: 18 }, { wch: 14 }, { wch: 9 }, { wch: 34 }, { wch: 24 }, { wch: 14 }, { wch: 14 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Historial de precios');
  XLSX.writeFile(wb, `Historial de precios - ${fmtDateShort(new Date().toISOString())}.xlsx`);
}

/* ---------------- Init ---------------- */

(function initSession() {
  const savedUser = loadSession();
  if (savedUser && findUser(savedUser)) {
    state.currentUser = savedUser;
    state.screen = 'location';
  }
})();

applyTheme(getTheme());
applyViewMode(getViewMode());

render();

/* ---------------- Actualizaciones automáticas ----------------
   Cuando subís cambios nuevos a GitHub, el celular de cada persona
   descarga la versión nueva en segundo plano, se activa sola y la
   página se recarga sola. El conteo en curso no se pierde porque se
   guarda en el celular con cada cambio. Única excepción: si
   batodesrets tiene precios editados sin guardar, se muestra un
   banner para que los guarde antes de recargar. */

function showUpdateBanner(waitingWorker) {
  if (document.getElementById('updateBanner')) return;
  const banner = document.createElement('div');
  banner.id = 'updateBanner';
  banner.className = 'update-banner';
  banner.innerHTML = `
    <span>Hay una actualización disponible</span>
    <button id="updateBannerBtn">Actualizar</button>
  `;
  document.body.appendChild(banner);
  document.getElementById('updateBannerBtn').onclick = () => {
    banner.querySelector('button').textContent = 'Actualizando…';
    waitingWorker.postMessage('SKIP_WAITING');
  };
}

if ('serviceWorker' in navigator) {
  let refreshing = false;
  const doReload = () => {
    if (refreshing) return;
    refreshing = true;
    // Si hay un campo con foco (ej. escribiendo una cantidad), lo soltamos
    // primero para que se dispare su guardado antes de recargar.
    const el = document.activeElement;
    if (el && typeof el.blur === 'function') el.blur();
    setTimeout(() => window.location.reload(), 150);
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const hayPreciosSinGuardar = state.screen === 'prices' && Object.keys(priceEditsBuffer || {}).length > 0;
    if (hayPreciosSinGuardar) {
      if (document.getElementById('updateBanner')) return;
      const banner = document.createElement('div');
      banner.id = 'updateBanner';
      banner.className = 'update-banner';
      banner.innerHTML = `<span>Versión nueva lista. Guardá los precios y tocá Recargar</span><button id="updateBannerBtn">Recargar</button>`;
      document.body.appendChild(banner);
      document.getElementById('updateBannerBtn').onclick = doReload;
      return;
    }
    doReload();
  });

  window.addEventListener('load', () => {
    // updateViaCache 'none': el celular siempre pregunta a GitHub si hay un
    // service-worker.js nuevo, sin usar una copia guardada por el navegador.
    navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' }).then((reg) => {
      // Si ya hay una versión nueva esperando (por ejemplo, se descargó
      // mientras la app estaba cerrada), avisamos apenas se abre.
      if (reg.waiting) reg.waiting.postMessage('SKIP_WAITING');

      reg.addEventListener('updatefound', () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            newWorker.postMessage('SKIP_WAITING');
          }
        });
      });

      // Revisa si hay una versión nueva cada vez que la app vuelve a
      // primer plano, y cada 5 minutos si se la deja abierta.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
      setInterval(() => reg.update().catch(() => {}), 5 * 60 * 1000);
    }).catch(() => {});
  });
}

// Pide al navegador que no borre los datos de la app (conteo en curso) si falta espacio.
try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
