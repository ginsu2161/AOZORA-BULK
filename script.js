const hotelRooms = {};
DB.hotels.forEach(h => hotelRooms[h] = []);
DB.price.forEach(p => {
  if(!hotelRooms[p.hotel]) hotelRooms[p.hotel] = [];
  if(!hotelRooms[p.hotel].includes(p.room)) hotelRooms[p.hotel].push(p.room);
});

function fmt(n){ return n.toLocaleString('ja-JP'); }

// Always show room types in a consistent order: シングル, ツイン, トリプル first,
// then any other room names (e.g. ANA's コンフォート/プレミアム variants) keep their
// original relative order from the data.
const ROOM_ORDER = ['シングル', 'ツイン', 'トリプル'];
function roomSortKey(roomName){
  for(let i = 0; i < ROOM_ORDER.length; i++){
    if(roomName.includes(ROOM_ORDER[i])) return i;
  }
  return ROOM_ORDER.length;
}
function sortRooms(rooms){
  return rooms
    .map((room, idx) => ({ room, idx }))
    .sort((a, b) => (roomSortKey(a.room) - roomSortKey(b.room)) || (a.idx - b.idx))
    .map(x => x.room);
}

const ANA_HOTEL = DB.fit_ana.hotel;
const SOLARIA_HOTEL = DB.fit_solaria.hotel;

// FIT pricing at these hotels can be less reliable than the group rate, so
// show a caution note whenever the guest count falls into their FIT range.
const FIT_UNCERTAIN_HOTELS = {
  '登別万世閣': 14,
  '洞爺万世閣ホテルレイクサイドテラス': 14,
  [DB.fit_ana.hotel]: DB.fit_ana.threshold
};

// General notes shown whenever this hotel is selected, regardless of guest count.
const HOTEL_GENERAL_NOTES = {
  'JRタワー日航札幌': 'こちらの料金はモデレートツインを基準に算出しています。'
};

function findRowIn(list, hotel, room, dateStr){
  return list.find(p => p.hotel === hotel && p.room === room && p.start <= dateStr && p.end >= dateStr) || null;
}

function findPriceRow(hotel, room, dateStr){
  return findRowIn(DB.price, hotel, room, dateStr);
}

function getAccommodationTax(hotel, afterTax){
  const rows = DB.tax.filter(r => r.hotel === hotel);
  for(const r of rows){
    const max = (r.max === null || r.max === undefined) ? Infinity : r.max;
    if(afterTax >= r.min && afterTax < max) return r.tax;
  }
  return 0;
}

function getBathTax(hotel){
  const v = DB.bath[hotel];
  return (v === null || v === undefined) ? 0 : v;
}

function weekdayIndexUTC(dateStr){
  const [y,m,d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m-1, d)).getUTCDay();
}

function isClosedRow(row){
  return typeof row.base === 'string' || typeof row.fri === 'string' || typeof row.sat === 'string';
}

function surchargeFor(row, dow){
  if(dow === 5) return row.fri;
  if(dow === 6) return row.sat;
  return 0;
}

/**
 * Works out the room base/surcharge to use and the FIT surtax (diff) to add,
 * given the hotel's own FIT/団体(group) rules.
 * Returns { ok:true, row, diff } or { ok:false, reason }
 */
function monthDay(dateStr){
  return dateStr.slice(5); // 'MM-DD'
}

function isInSeasonalClosure(hotel, dateStr){
  const closure = DB.seasonal_closure && DB.seasonal_closure[hotel];
  if(!closure) return false;
  const md = monthDay(dateStr);
  if(closure.start_md <= closure.end_md){
    return md >= closure.start_md && md <= closure.end_md;
  }
  return md >= closure.start_md || md <= closure.end_md;
}

function resolveQuote(hotel, room, dateStr, guests){
  if(isInSeasonalClosure(hotel, dateStr)) return { ok:false, reason:'seasonal_closed' };

  if(hotel === SOLARIA_HOTEL && guests <= DB.fit_solaria.threshold){
    const row = findRowIn(DB.fit_solaria.price, hotel, room, dateStr);
    if(!row) return { ok:false, reason:'no_data' };
    if(isClosedRow(row)) return { ok:false, reason:'closed' };
    return { ok:true, row, diff:0 };
  }

  const groupRow = findPriceRow(hotel, room, dateStr);
  if(!groupRow) return { ok:false, reason:'no_data' };
  if(isClosedRow(groupRow)) return { ok:false, reason:'closed' };

  if(hotel === ANA_HOTEL){
    if(guests > DB.fit_ana.threshold) return { ok:true, row:groupRow, diff:0 };
    const tier = DB.fit_ana.tiers.find(t => guests >= t.min && guests <= t.max);
    const diff = tier ? tier.amount : 0;
    return { ok:true, row:groupRow, diff };
  }

  const dateOverride = DB.fit_date_override && DB.fit_date_override[hotel];
  if(dateOverride){
    if(guests > dateOverride.threshold) return { ok:true, row:groupRow, diff:0 };
    const matched = dateOverride.ranges.find(rg => dateStr >= rg.start && dateStr <= rg.end);
    const diff = matched ? matched.amount : dateOverride.default_amount;
    return { ok:true, row:groupRow, diff };
  }

  const specialEntry = DB.fit_special_period && DB.fit_special_period[hotel];
  if(specialEntry){
    if(guests > specialEntry.threshold) return { ok:true, row:groupRow, diff:0 };
    if(specialEntry.zero_fit_ranges){
      const inZero = specialEntry.zero_fit_ranges.some(rg => dateStr >= rg.start && dateStr <= rg.end);
      if(inZero) return { ok:true, row:groupRow, diff:0 };
    }
    const special = specialEntry.special_ranges.some(rg => dateStr >= rg.start && dateStr <= rg.end);
    const bracket = specialEntry.rooms[room];
    const diff = bracket ? (special ? bracket.special : bracket.normal) : 0;
    return { ok:true, row:groupRow, diff };
  }

  const entry = DB.fit_simple[hotel];
  if(entry && entry.threshold > 0 && guests <= entry.threshold){
    if(DB.fit_inquiry_hotels && DB.fit_inquiry_hotels.includes(hotel)){
      return { ok:false, reason:'fit_inquiry' };
    }
    return { ok:true, row:groupRow, diff:entry.amount };
  }
  return { ok:true, row:groupRow, diff:0 };
}

function computeFinalPrice(hotel, dateStr, quote){
  const { row } = quote;
  if(row.base === 0 && row.fri === 0 && row.sat === 0) return null;
  const dow = weekdayIndexUTC(dateStr);
  const surcharge = surchargeFor(row, dow);

  const preTax = row.base + surcharge + quote.diff;
  const afterTax = Math.round(preTax * 1.1);
  const accTax = getAccommodationTax(hotel, afterTax);
  const bathTax = getBathTax(hotel);
  const totalBeforeRound = afterTax + accTax + bathTax;
  return Math.ceil(totalBeforeRound / 100) * 100;
}

let minD = null, maxD = null;
DB.price.forEach(p => {
  if(minD === null || p.start < minD) minD = p.start;
  if(maxD === null || p.end > maxD) maxD = p.end;
});

/* ---------------------------------------------------------------- */
/* Multi-row team itinerary UI                                       */
/* ---------------------------------------------------------------- */

const itineraryList = document.getElementById('itineraryList');
const addRowBtn = document.getElementById('addRowBtn');
const rowCountEl = document.getElementById('rowCount');
const guestInput = document.getElementById('guestInput');
const logoBtn = document.getElementById('logoBtn');

const MAX_ROWS = 10;
let rows = [];
let nextId = 1;
let openRowId = null;

// Japanese reading (yomi) for each hotel, used only to sort the dropdown
// in natural あいうえお order (kanji/romaji names don't sort correctly on their own).
const HOTEL_YOMI = {
  'アートホテル旭川': 'あーとほてるあさひかわ',
  'アパホテル＆リゾート札幌': 'あぱほてるあんどりぞーとさっぽろ',
  'イビススタイルズ札幌': 'いびすすたいるずさっぽろ',
  '祝いの宿 登別グランドホテル': 'いわいのやどのぼりべつぐらんどほてる',
  'ANAクラウンプラザホテル 千歳': 'えーえぬえーくらうんぷらざほてるちとせ',
  'ANAクラウンプラザホテル 札幌': 'えーえぬえーくらうんぷらざほてるさっぽろ',
  'ガトーキングダム札幌': 'がとーきんぐだむさっぽろ',
  '札幌北広島クラッセホテル': 'さっぽろきたひろしまくらっせほてる',
  '札幌プリンスホテル': 'さっぽろぷりんすほてる',
  'JRタワー日航札幌': 'じぇーあーるたわーにっこうさっぽろ',
  '定山渓温泉 ホテル鹿の湯': 'じょうざんけいおんせんほてるしかのゆ',
  '定山渓ビューホテル': 'じょうざんけいびゅーほてる',
  '定山渓万世閣ホテルミリオーネ': 'じょうざんけいまんせいかくほてるみりおーね',
  'ソラリア西鉄ホテル札幌': 'そらりあにしてつほてるさっぽろ',
  '洞爺サンパレスリゾート＆スパ': 'とうやさんぱれすりぞーとあんどすぱ',
  '洞爺万世閣ホテルレイクサイドテラス': 'とうやまんせいかくほてるれいくさいどてらす',
  'ニューオータニイン札幌': 'にゅーおーたにいんさっぽろ',
  '登別温泉 ホテルまほろば': 'のぼりべつおんせんほてるまほろば',
  '登別万世閣': 'のぼりべつまんせいかく',
  '美瑛白金温泉 ホテルパークヒルズ': 'びえいしろがねおんせんほてるぱーくひるず',
  'プレミアホテル-TSUBAKI-札幌': 'ぷれみあほてるつばきさっぽろ',
  'プレミアホテル中島公園札幌': 'ぷれみあほてるなかじまこうえんさっぽろ',
  '望楼NOGUCHI函館': 'ぼうろうのぐちはこだて',
  'グランドパーク小樽': 'ぐらんどぱーくおたる',
  'ホテル大雪(層雲峡）': 'ほてるたいせつそううんきょう',
  'マイステイズプレミア札幌パーク': 'まいすていずぷれみあさっぽろぱーく',
  '緑の風リゾートきたゆざわ': 'みどりのかぜりぞーときたゆざわ',
  'パークホテル雅亭': 'ぱーくほてるみやびてい',
  '平成館 しおさい亭': 'へいせいかんしおさいてい',
  '平成館 海羊亭': 'へいせいかんかいようてい',
  '石水亭': 'せきすいてい'
};
const hotelsSorted = [...DB.hotels].sort((a, b) => {
  const ya = HOTEL_YOMI[a] || a, yb = HOTEL_YOMI[b] || b;
  return ya.localeCompare(yb, 'ja');
});

function pad2(n){ return n < 10 ? '0' + n : '' + n; }

function addDays(dateStr, days){
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function formatDateDisplay(dateStr){
  const [y, m, d] = dateStr.split('-').map(Number);
  return `${y}年${m}月${d}日`;
}

function initRowCalendarView(row){
  const todayStr = new Date().toISOString().slice(0, 10);
  let base = row.date || ((minD && minD > todayStr) ? minD : todayStr);
  if(maxD && base > maxD) base = maxD;
  const [y, m] = base.split('-').map(Number);
  row.viewYear = y;
  row.viewMonth = m - 1;
}

function updateDateTrigger(row){
  const btn = row.el.dateTrigger;
  if(row.date){
    btn.textContent = formatDateDisplay(row.date);
    btn.classList.remove('is-placeholder');
  } else {
    btn.textContent = '日付を選択';
    btn.classList.add('is-placeholder');
  }
}

function renderRowCalendar(row){
  const { calTitleEl, calGridEl, prevBtn, nextBtn } = row.el;
  calTitleEl.textContent = `${row.viewYear}年 ${row.viewMonth + 1}月`;

  const monthStart = `${row.viewYear}-${pad2(row.viewMonth + 1)}-01`;
  const daysInMonth = new Date(row.viewYear, row.viewMonth + 1, 0).getDate();
  const monthEnd = `${row.viewYear}-${pad2(row.viewMonth + 1)}-${pad2(daysInMonth)}`;
  prevBtn.disabled = !!(minD && monthEnd < minD);
  nextBtn.disabled = !!(maxD && monthStart > maxD);

  calGridEl.innerHTML = '';
  const firstDow = new Date(row.viewYear, row.viewMonth, 1).getDay();
  const todayStr = new Date().toISOString().slice(0, 10);

  for(let i = 0; i < firstDow; i++){
    const empty = document.createElement('span');
    empty.className = 'cal-cell empty';
    calGridEl.appendChild(empty);
  }

  for(let d = 1; d <= daysInMonth; d++){
    const dateStr = `${row.viewYear}-${pad2(row.viewMonth + 1)}-${pad2(d)}`;
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'cal-cell';
    cell.textContent = d;

    const outOfRange = (minD && dateStr < minD) || (maxD && dateStr > maxD);
    if(outOfRange){
      cell.classList.add('disabled');
      cell.disabled = true;
    } else {
      cell.addEventListener('click', () => {
        row.date = dateStr;
        updateDateTrigger(row);
        closeAllCalendars();
        updateRowResults(row.id);
      });
    }
    if(dateStr === todayStr) cell.classList.add('today');
    if(dateStr === row.date) cell.classList.add('selected');
    calGridEl.appendChild(cell);
  }
}

function closeAllCalendars(){
  rows.forEach(r => {
    if(r.el && r.el.calPopup) r.el.calPopup.hidden = true;
  });
  openRowId = null;
}

function openCalendarFor(row){
  if(openRowId === row.id){
    closeAllCalendars();
    return;
  }
  closeAllCalendars();
  row.el.calPopup.hidden = false;
  openRowId = row.id;
  renderRowCalendar(row);
}

document.addEventListener('click', (e) => {
  if(openRowId === null) return;
  const row = rows.find(r => r.id === openRowId);
  if(!row || !row.el) return;
  if(row.el.calPopup.contains(e.target) || row.el.dateTrigger.contains(e.target)) return;
  closeAllCalendars();
});

function buildHotelOptions(selectEl){
  const optNone = document.createElement('option');
  optNone.value = '';
  optNone.textContent = '-- ホテルを選択 --';
  selectEl.appendChild(optNone);
  hotelsSorted.forEach(h => {
    const opt = document.createElement('option');
    opt.value = h;
    opt.textContent = h;
    selectEl.appendChild(opt);
  });
}

function cardsMarkup(row){
  const guests = parseInt(guestInput.value, 10);
  if(!row.date || !row.hotel){
    return `<span class="row-placeholder">ホテルとチェックイン日を選択してください</span>`;
  }
  if(!guests || guests < 1){
    return `<span class="row-placeholder">上部で人数を入力してください</span>`;
  }

  const roomList = sortRooms(hotelRooms[row.hotel] || []);
  if(roomList.length === 0){
    return `<span class="row-placeholder">この日程・ホテルの料金データが見つかりません</span>`;
  }

  return roomList.map(room => {
    const quote = resolveQuote(row.hotel, room, row.date, guests);
    if(!quote.ok){
      const msg = quote.reason === 'closed' ? '休館日'
        : quote.reason === 'seasonal_closed' ? (DB.seasonal_closure[row.hotel] && DB.seasonal_closure[row.hotel].label)
        : quote.reason === 'fit_inquiry' ? 'FIT料金は別途お問い合わせが必要です。'
        : '情報なし';
      return `<div class="mini-card mini-card--empty"><div class="mini-room">${room}</div><div class="mini-price">${msg}</div></div>`;
    }
    const price = computeFinalPrice(row.hotel, row.date, quote);
    const priceText = price === null ? '-' : `¥${fmt(price)}`;
    return `<div class="mini-card"><div class="mini-room">${room}</div><div class="mini-price">${priceText}</div></div>`;
  }).join('');
}

function notesMarkup(row){
  const notes = [];
  if(row.hotel && HOTEL_GENERAL_NOTES[row.hotel]){
    notes.push(HOTEL_GENERAL_NOTES[row.hotel]);
  }
  const guests = parseInt(guestInput.value, 10);
  if(row.date && row.hotel && guests && guests >= 1){
    const fitThreshold = FIT_UNCERTAIN_HOTELS[row.hotel];
    if(fitThreshold !== undefined && guests <= fitThreshold){
      notes.push('FIT料金は予想金額のため、多少の誤差がある場合がございます。');
    }
  }
  return notes.map(n => `<div class="row-fit-note">${n}</div>`).join('');
}

function updateRowResults(id){
  const row = rows.find(r => r.id === id);
  if(!row || !row.el) return;
  row.el.resultsDiv.innerHTML = cardsMarkup(row);
  row.el.notesDiv.innerHTML = notesMarkup(row);
}

function updateAllResults(){
  rows.forEach(row => updateRowResults(row.id));
}

function renumberRows(){
  rows.forEach((row, idx) => {
    if(row.el && row.el.badge) row.el.badge.textContent = String(idx + 1);
  });
}

function updateFooter(){
  rowCountEl.textContent = `${rows.length} / ${MAX_ROWS} 日程`;
  addRowBtn.disabled = rows.length >= MAX_ROWS;
  rows.forEach(row => {
    if(row.el && row.el.removeBtn) row.el.removeBtn.disabled = rows.length <= 1;
  });
}

function addRow(){
  if(rows.length >= MAX_ROWS) return;
  const prevRow = rows[rows.length - 1];
  const row = { id: nextId++, date: '', hotel: '' };

  if(prevRow && prevRow.date){
    const candidate = addDays(prevRow.date, 1);
    if((!minD || candidate >= minD) && (!maxD || candidate <= maxD)){
      row.date = candidate;
    }
  }

  rows.push(row);

  const wrapper = document.createElement('div');
  wrapper.className = 'itinerary-row';
  wrapper.dataset.rowId = String(row.id);

  const badge = document.createElement('div');
  badge.className = 'row-index-badge';
  wrapper.appendChild(badge);

  const connector = document.createElement('div');
  connector.className = 'row-connector';
  wrapper.appendChild(connector);

  const card = document.createElement('div');
  card.className = 'row-card';

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'row-remove';
  removeBtn.title = 'この日程を削除';
  removeBtn.innerHTML = '&times;';
  card.appendChild(removeBtn);

  const controls = document.createElement('div');
  controls.className = 'row-controls';

  const dateField = document.createElement('div');
  dateField.className = 'row-field date-field';
  const dateLabel = document.createElement('label');
  dateLabel.textContent = 'チェックイン日';
  const dateTrigger = document.createElement('button');
  dateTrigger.type = 'button';
  dateTrigger.className = 'date-trigger is-placeholder';
  dateTrigger.textContent = '日付を選択';

  const calPopup = document.createElement('div');
  calPopup.className = 'cal-popup';
  calPopup.hidden = true;

  const calHead = document.createElement('div');
  calHead.className = 'cal-head';
  const prevBtn = document.createElement('button');
  prevBtn.type = 'button'; prevBtn.className = 'cal-nav'; prevBtn.textContent = '\u2039';
  const calTitleEl = document.createElement('span');
  calTitleEl.className = 'cal-title';
  const nextBtn = document.createElement('button');
  nextBtn.type = 'button'; nextBtn.className = 'cal-nav'; nextBtn.textContent = '\u203a';
  calHead.appendChild(prevBtn);
  calHead.appendChild(calTitleEl);
  calHead.appendChild(nextBtn);

  const calWeekdays = document.createElement('div');
  calWeekdays.className = 'cal-weekdays';
  ['日','月','火','水','木','金','土'].forEach(w => {
    const s = document.createElement('span');
    s.textContent = w;
    calWeekdays.appendChild(s);
  });

  const calGridEl = document.createElement('div');
  calGridEl.className = 'cal-grid';

  calPopup.appendChild(calHead);
  calPopup.appendChild(calWeekdays);
  calPopup.appendChild(calGridEl);

  dateField.appendChild(dateLabel);
  dateField.appendChild(dateTrigger);
  dateField.appendChild(calPopup);

  const hotelField = document.createElement('div');
  hotelField.className = 'row-field';
  const hotelLabel = document.createElement('label');
  hotelLabel.textContent = 'ホテル';
  const hotelSelect = document.createElement('select');
  buildHotelOptions(hotelSelect);
  hotelField.appendChild(hotelLabel);
  hotelField.appendChild(hotelSelect);

  controls.appendChild(dateField);
  controls.appendChild(hotelField);
  card.appendChild(controls);

  const resultsDiv = document.createElement('div');
  resultsDiv.className = 'row-results';
  card.appendChild(resultsDiv);

  const notesDiv = document.createElement('div');
  notesDiv.className = 'row-notes';
  card.appendChild(notesDiv);

  wrapper.appendChild(card);
  itineraryList.appendChild(wrapper);

  row.el = { wrapper, badge, resultsDiv, notesDiv, removeBtn, dateTrigger, calPopup, calTitleEl, calGridEl, prevBtn, nextBtn };

  updateDateTrigger(row);
  initRowCalendarView(row);
  renderRowCalendar(row);

  dateTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    openCalendarFor(row);
  });
  prevBtn.addEventListener('click', () => {
    row.viewMonth--;
    if(row.viewMonth < 0){ row.viewMonth = 11; row.viewYear--; }
    renderRowCalendar(row);
  });
  nextBtn.addEventListener('click', () => {
    row.viewMonth++;
    if(row.viewMonth > 11){ row.viewMonth = 0; row.viewYear++; }
    renderRowCalendar(row);
  });
  hotelSelect.addEventListener('change', () => {
    row.hotel = hotelSelect.value;
    updateRowResults(row.id);
  });
  removeBtn.addEventListener('click', () => removeRow(row.id));

  updateRowResults(row.id);
  renumberRows();
  updateFooter();
}

function removeRow(id){
  if(rows.length <= 1) return;
  const row = rows.find(r => r.id === id);
  rows = rows.filter(r => r.id !== id);
  if(row && row.el && row.el.wrapper && row.el.wrapper.remove) row.el.wrapper.remove();
  if(openRowId === id) openRowId = null;
  renumberRows();
  updateFooter();
}

function resetAll(){
  rows = [];
  nextId = 1;
  openRowId = null;
  itineraryList.innerHTML = '';
  guestInput.value = '';
  addRow();
}

guestInput.addEventListener('input', updateAllResults);
addRowBtn.addEventListener('click', addRow);
logoBtn.addEventListener('click', resetAll);

addRow();
