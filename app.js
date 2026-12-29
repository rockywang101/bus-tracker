const BASE_URL = 'https://tcgbusfs.blob.core.windows.net/ntpcbus/' // 新北市
const TAIPEI_BASE_URL = 'https://tcgbusfs.blob.core.windows.net/blobbus/'
const REFRESH_MS = 20000 // 車機約每 20 秒回報一次
const ESTIMATE_REFRESH_MS = 60000 // 官方預估一分鐘才變一次，檔案又大，不用抓那麼勤
const STOPPED_METERS = 50 // GPS 會飄，移動不到這個距離就當作沒動
const STOPPED_SECONDS = 60
const STALE_SECONDS = 90
const PARKED_MS = 10 * 60 * 1000 // 沒動、也這麼久沒有進離站，就當作在休息或還沒發車
const LONG_LEG_METERS = 3000 // 國道段本來就很久沒有站，不能這樣判斷
const PACE_BUFFER_SECONDS = 120 // 比快慢時兩邊都加這個秒數，剛上路遇到紅燈才不會被當成慢好幾倍
const MIN_PACE = 0.5
const MAX_PACE = 2.5
const CELL_METERS = 500 // 把路線切成一格一格，各自算車速
const TRAFFIC_WINDOW_MS = 10 * 60 * 1000 // 只看最近 10 分鐘開過的車
const USUAL_WEIGHT_SECONDS = 120 // 平常車速算作幾秒的紀錄；車越多，即時車速的份量就越重
const MAX_REPORT_GAP_SECONDS = 130 // 兩次回報隔太久，中間可能繞去別的路
const MAX_SPEED = 32 // 公尺／秒，超過就是 GPS 跳動
const SNAPSHOT_SECONDS = 20
const MAX_OFF_ROAD_METERS = 40
const MAX_HEADING_DIFFERENCE = 50
const STOP_LABEL_ZOOM = 15 // 放大到這個程度才顯示所有站名
const NOT_UPDATED_SECONDS = 60 // 超過這麼久沒更新，上方就變紅
const REMEMBER_EVENT_MS = 60 * 60 * 1000

const route = window.ROUTE
const stopById = new Map(route.stops.map((stop) => [stop.id, stop]))
const target = stopById.get(route.targetStopId)
const lastProbes = new Map() // 車號 → 上次回報在路線上的位置，所有路線的公車都算
let travels = [] // 最近各公車在這條路上實際開的一小段：{ at, from, to, meters, seconds }
const anchors = new Map() // 車號 → 這台車目前停留的位置與開始時間，用來判斷有沒有在動
const rememberedEvents = new Map() // 官方的進、離站紀錄約 10 分鐘沒更新就會消失，國道那段常超過，要自己記住
const markers = new Map()
let officialSeconds = null
let estimateFetchedAt = 0
let sourceUpdateTime = null // 官方資料上標的更新時間，有變才算真的更新
let updatedAt = null
let updateFailed = false

const map = L.map('map').setView([target.lat, target.lon], 13)
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map)
// 公車要疊在站名上面，不然會被站名蓋住
map.createPane('buses').style.zIndex = 660

const realStops = route.stops.filter((stop) => !stop.name.includes('虛擬站'))
realStops.forEach((stop, index) => {
  const isTarget = stop === target
  // 厚德往蘆洲是往左上走，站名輪流放右上、左下，才不會蓋住隔壁站；目標站固定在右上
  const labelOnRight = (index - realStops.indexOf(target)) % 2 === 0
  L.circleMarker([stop.lat, stop.lon], {
    radius: isTarget ? 12 : 8,
    color: '#fff',
    fillColor: isTarget ? '#dc2626' : '#1d4ed8',
    fillOpacity: 1,
    weight: 3,
  }).bindTooltip(stop.name, {
    permanent: true,
    direction: labelOnRight ? 'right' : 'left',
    offset: labelOnRight ? [8, -14] : [-8, 14],
    className: isTarget ? 'stop-label target' : 'stop-label',
  }).addTo(map)
})
// 縮小時站牌擠在一起，只留目標站的站名
const updateStopLabels = () => map.getContainer().classList.toggle('hide-stop-labels', map.getZoom() < STOP_LABEL_ZOOM)
map.on('zoomend', updateStopLabels)
updateStopLabels()
document.getElementById('title').textContent = `${route.routeName} 往${route.destination}｜${target.name}`

async function load(name, baseUrl = BASE_URL) {
  const response = await fetch(`${baseUrl}${name}.gz`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`${name} HTTP ${response.status}`)
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'))
  return new Response(stream).json()
}

const parseTime = (text) => new Date(`${text.replace(' ', 'T')}+08:00`).getTime()
const minutesText = (seconds) => (seconds < 60 ? `${Math.max(0, Math.round(seconds))} 秒` : `${Math.floor(seconds / 60)} 分鐘`)
const distanceText = (meters) => (meters < 1000 ? `${Math.round(meters / 10) * 10} 公尺` : `${(meters / 1000).toFixed(1)} 公里`)

function stoppedSeconds(busId, position, reportedAt) {
  const anchor = anchors.get(busId)
  if (!anchor || map.distance(anchor.position, position) > STOPPED_METERS) {
    anchors.set(busId, { position, since: reportedAt })
    return 0
  }
  return (reportedAt - anchor.since) / 1000
}

// 點到線段的距離，以及投影點落在線段上的比例（0＝起點，1＝終點）
function projectToSegment([lat, lon], [startLat, startLon], [endLat, endLon]) {
  const metersPerLat = 110600
  const metersPerLon = 111320 * Math.cos((lat * Math.PI) / 180)
  const x = (lon - startLon) * metersPerLon
  const y = (lat - startLat) * metersPerLat
  const segmentX = (endLon - startLon) * metersPerLon
  const segmentY = (endLat - startLat) * metersPerLat
  const length = Math.hypot(segmentX, segmentY)
  const ratio = Math.min(1, Math.max(0, (x * segmentX + y * segmentY) / (length ** 2 || 1)))
  return { distance: Math.hypot(x - ratio * segmentX, y - ratio * segmentY), ratio, length }
}

// 沒有進、離站紀錄時，用 GPS 找車子在哪兩站之間，回傳前一站。
// 路線有些地方會繞回附近，距離差不多時取比較前面的那段，寧可多顯示一台也不要誤判成已過站。
function guessLastStop(position) {
  const distances = route.stops.slice(0, -1).map((stop, index) => {
    const next = route.stops[index + 1]
    return projectToSegment(position, [stop.lat, stop.lon], [next.lat, next.lon]).distance
  })
  const nearest = Math.min(...distances)
  return route.stops[distances.findIndex((distance) => distance <= nearest + 300)]
}

// ---- 到站時間：看最近 10 分鐘開過同一段路的公車（不分路線）實際多快 ----

const METERS_PER_LAT = 110600
const METERS_PER_LON = 111320 * Math.cos((target.lat * Math.PI) / 180)
const segments = [] // 路線切成的小線段，start 是從起點算起的公尺數
let pathMeters = 0
for (let index = 0; index < route.path.length - 1; index++) {
  const [startLat, startLon] = route.path[index]
  const [endLat, endLon] = route.path[index + 1]
  const dx = (endLon - startLon) * METERS_PER_LON
  const dy = (endLat - startLat) * METERS_PER_LAT
  const length = Math.hypot(dx, dy)
  if (!length) continue
  const heading = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360
  segments.push({ startLat, startLon, dx, dy, length, heading, start: pathMeters })
  pathMeters += length
}

// 每一站在路線上的公尺數
const legTotal = route.stops.reduce((sum, stop) => sum + stop.metersToNext, 0)
let travelledLegs = 0
for (const stop of route.stops) {
  stop.meters = (travelledLegs * pathMeters) / legTotal
  travelledLegs += stop.metersToNext
}

// 平常車速：沒有車剛開過的路段就用這個
const usualSpeeds = Array.from({ length: Math.floor(pathMeters / CELL_METERS) + 1 }, (_, cell) => {
  const middle = Math.min((cell + 0.5) * CELL_METERS, pathMeters - 1)
  const index = route.stops.findLastIndex((stop) => stop.meters <= middle)
  const stop = route.stops[index]
  const length = route.stops[index + 1].meters - stop.meters
  // 同一段裡前後快慢差很多（國道接市區）就拆開算
  let from = stop.meters
  for (const part of window.LEG_PARTS?.[stop.id] ?? []) {
    from += part.share * length
    if (middle < from) return (part.share * length) / part.seconds
  }
  return length / window.LEG_SECONDS[stop.id]
})

// 找出位置在路線上的公尺數。heading 用來排除對向車道，以及國道和平面道路交會的地方
function locate([lat, lon], { heading = null, from = 0, to = Infinity }) {
  let best = null
  for (const segment of segments) {
    if (segment.start + segment.length < from || segment.start > to) continue
    if (heading !== null && Math.abs(((heading - segment.heading + 540) % 360) - 180) > MAX_HEADING_DIFFERENCE) continue
    const x = (lon - segment.startLon) * METERS_PER_LON
    const y = (lat - segment.startLat) * METERS_PER_LAT
    const ratio = Math.min(1, Math.max(0, (x * segment.dx + y * segment.dy) / segment.length ** 2))
    const distance = Math.hypot(x - ratio * segment.dx, y - ratio * segment.dy)
    if (!best || distance < best.distance) best = { distance, meters: segment.start + ratio * segment.length }
  }
  return best
}

const lats = route.path.map(([lat]) => lat)
const lons = route.path.map(([, lon]) => lon)
const bounds = { south: Math.min(...lats) - 0.001, north: Math.max(...lats) + 0.001, west: Math.min(...lons) - 0.001, east: Math.max(...lons) + 0.001 }

function collectTraffic(allBuses) {
  for (const bus of allBuses) {
    const position = [Number(bus.Latitude), Number(bus.Longitude)]
    if (position[0] < bounds.south || position[0] > bounds.north || position[1] < bounds.west || position[1] > bounds.east) continue
    const at = parseTime(bus.DataTime)
    const last = lastProbes.get(bus.BusID)
    if (last && at <= last.at) continue
    const located = locate(position, { heading: Number(bus.Azimuth) })
    if (!located || located.distance > MAX_OFF_ROAD_METERS) {
      lastProbes.delete(bus.BusID)
      continue
    }
    const { meters } = located
    lastProbes.set(bus.BusID, { at, meters })
    const seconds = last ? (at - last.at) / 1000 : Infinity
    if (seconds > MAX_REPORT_GAP_SECONDS) {
      // 第一次看到這台車，還不知道它開了多遠，先用車速表的數字
      travels.push({ at, from: meters, to: meters, meters: (Number(bus.Speed) / 3.6) * SNAPSHOT_SECONDS, seconds: SNAPSHOT_SECONDS })
      continue
    }
    const moved = meters - last.meters
    if (moved < -30 || moved > seconds * MAX_SPEED) continue
    travels.push({ at, from: last.meters, to: Math.max(last.meters, meters), meters: Math.max(0, moved), seconds })
  }
  travels = travels.filter((travel) => Date.now() - travel.at <= TRAFFIC_WINDOW_MS)
}

function currentSpeeds() {
  const cells = usualSpeeds.map((speed) => ({ meters: speed * USUAL_WEIGHT_SECONDS, seconds: USUAL_WEIGHT_SECONDS }))
  for (const travel of travels) {
    const first = Math.floor(travel.from / CELL_METERS)
    const last = Math.min(cells.length - 1, Math.floor(travel.to / CELL_METERS))
    const span = travel.to - travel.from
    for (let cell = first; cell <= last; cell++) {
      const overlap = Math.min(travel.to, (cell + 1) * CELL_METERS) - Math.max(travel.from, cell * CELL_METERS)
      const share = span < 1 ? 1 : overlap / span
      cells[cell].meters += travel.meters * share
      cells[cell].seconds += travel.seconds * share
    }
  }
  return cells.map((cell) => Math.max(0.7, cell.meters / cell.seconds))
}

function secondsBetween(from, to, speeds) {
  let seconds = 0
  for (let cell = Math.floor(from / CELL_METERS); cell * CELL_METERS < to; cell++) {
    seconds += (Math.min(to, (cell + 1) * CELL_METERS) - Math.max(from, cell * CELL_METERS)) / speeds[cell]
  }
  return seconds
}

// 車子在路線上的公尺數。只在上一站和下一站之間找，路線繞回附近時才不會認錯
function busMeters(position, lastStop, atStop) {
  const next = route.stops[route.stops.indexOf(lastStop) + 1]
  if (atStop || !next) return lastStop.meters
  const { meters } = locate(position, { from: lastStop.meters, to: next.meters })
  return Math.min(next.meters, Math.max(lastStop.meters, meters))
}

// 長路段（國道）中間沒有站：看這台車離開上一站到現在，花的時間是照路況該花的幾倍，剩下的路也照這個倍數算
function paceOf(lastStop, meters, elapsedSeconds, speeds) {
  const expected = secondsBetween(lastStop.meters, meters, speeds)
  return Math.min(MAX_PACE, Math.max(MIN_PACE, (elapsedSeconds + PACE_BUFFER_SECONDS) / (expected + PACE_BUFFER_SECONDS)))
}

function secondsToTarget(meters, lastStop, pace, speeds) {
  const next = route.stops[route.stops.indexOf(lastStop) + 1]
  const legEnd = Math.min(next?.meters ?? target.meters, target.meters)
  return secondsBetween(meters, legEnd, speeds) * pace + secondsBetween(Math.max(meters, legEnd), target.meters, speeds)
}

function recallEvent(busId, event) {
  if (event && stopById.has(String(event.StopID))) {
    rememberedEvents.set(busId, event)
    return event
  }
  const remembered = rememberedEvents.get(busId)
  return remembered && Date.now() - parseTime(remembered.DataTime) < REMEMBER_EVENT_MS ? remembered : undefined
}

function describe(bus, latestEvent, speeds) {
  const event = recallEvent(bus.BusID, latestEvent)
  const position = [Number(bus.Latitude), Number(bus.Longitude)]
  const reportedAt = parseTime(bus.DataTime)
  const lastStop = event ? stopById.get(String(event.StopID)) : guessLastStop(position)
  const atStop = event?.CarOnStop === '1'
  const meters = busMeters(position, lastStop, atStop)
  const age = (Date.now() - reportedAt) / 1000
  const stopped = stoppedSeconds(bus.BusID, position, reportedAt)
  const onLongLeg = event && !atStop && lastStop.metersToNext >= LONG_LEG_METERS
  const pace = onLongLeg ? paceOf(lastStop, meters, (reportedAt - parseTime(event.DataTime)) / 1000, speeds) : 1
  const noStopEventMs = event ? reportedAt - parseTime(event.DataTime) : Infinity // 官方約 10 分鐘後就刪掉紀錄
  return {
    id: bus.BusID,
    position,
    speed: Number(bus.Speed),
    lastStop,
    guessed: !event,
    pace,
    arrivalSeconds: Math.max(0, secondsToTarget(meters, lastStop, pace, speeds) - age),
    atStop,
    lastStopAt: event ? parseTime(event.DataTime) : null,
    remaining: Math.max(0, target.meters - meters),
    reportedAt,
    age,
    stopped,
    parked: stopped * 1000 >= PARKED_MS
      || (Number(bus.Speed) === 0 && noStopEventMs >= PARKED_MS && lastStop.metersToNext < LONG_LEG_METERS),
    // 到了目標站但還沒離開，仍算搭得到
    passed: lastStop.seq > target.seq || (lastStop === target && event?.CarOnStop !== '1'),
  }
}

function lastStopText(bus) {
  if (bus.guessed) return `依位置推估，過了「${bus.lastStop.name}」`
  if (bus.atStop) return `在「${bus.lastStop.name}」`
  return `離開「${bus.lastStop.name}」${minutesText((Date.now() - bus.lastStopAt) / 1000)}`
}

function mainText(bus) {
  if (bus.lastStop === target) return `到站了：${target.name}`
  const stopsLeft = route.stops.filter((stop) => stop.seq > bus.lastStop.seq && stop.seq <= target.seq && !stop.name.includes('虛擬站')).length
  const distance = `剩 ${distanceText(bus.remaining)}`
  return stopsLeft === 1 ? `下一站就是｜${distance}` : `還有 ${stopsLeft} 站｜${distance}`
}

function arrivalText(bus) {
  if (bus.parked) return '停很久了，無法估計'
  const clock = new Date(Date.now() + bus.arrivalSeconds * 1000).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })
  return bus.arrivalSeconds < 60 ? '進站中' : `約 ${Math.round(bus.arrivalSeconds / 60)} 分鐘到（${clock}）`
}

function busClass(bus) {
  if (bus.passed) return 'passed'
  if (bus.age > STALE_SECONDS) return 'stale'
  if (bus.parked) return 'parked'
  return bus.stopped >= STOPPED_SECONDS ? 'stopped' : ''
}

function addLine(parent, className, text) {
  const line = document.createElement('div')
  line.className = className
  line.textContent = text
  parent.append(line)
}

// 回報時間每秒會由 tick() 更新，所以把時間點記在元素上
function addReportLine(parent, className, bus) {
  const line = document.createElement('div')
  line.className = className
  line.dataset.speed = bus.speed
  line.dataset.reportedAt = bus.reportedAt
  line.textContent = reportText(line)
  parent.append(line)
}

function reportText(line) {
  return `時速 ${line.dataset.speed}｜${minutesText((Date.now() - line.dataset.reportedAt) / 1000)}前回報`
}

function tick() {
  for (const line of document.querySelectorAll('[data-reported-at]')) line.textContent = reportText(line)
  const status = document.getElementById('status')
  if (updatedAt === null) {
    status.textContent = updateFailed ? '讀不到公車資料，20 秒後重試' : '讀取中…'
    status.className = updateFailed ? 'error' : ''
    return
  }
  const seconds = Math.floor((Date.now() - updatedAt) / 1000)
  status.textContent = `於 ${seconds} 秒前更新${updateFailed ? '（連線失敗，重試中）' : ''}`
  status.className = updateFailed || seconds > NOT_UPDATED_SECONDS ? 'error' : ''
}

const BUS_SVG = `<svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true">
  <rect x="1" y="14" width="4" height="9" rx="2" class="body"/><rect x="35" y="14" width="4" height="9" rx="2" class="body"/>
  <rect x="8" y="32" width="7" height="7" rx="2" fill="#111827"/><rect x="25" y="32" width="7" height="7" rx="2" fill="#111827"/>
  <rect x="5" y="2" width="30" height="33" rx="6" class="body" stroke="#fff" stroke-width="2"/>
  <rect x="12" y="5" width="16" height="4" rx="1.5" fill="#fff"/>
  <rect x="9" y="11.5" width="22" height="12" rx="2" fill="#e0f2fe"/>
  <circle cx="11.5" cy="29" r="2.5" fill="#fde047"/><circle cx="28.5" cy="29" r="2.5" fill="#fde047"/>
</svg>`

function drawMarkers(buses) {
  for (const [id, marker] of markers) {
    if (!buses.some((bus) => bus.id === id)) {
      marker.remove()
      markers.delete(id)
    }
  }
  for (const bus of buses) {
    const pin = document.createElement('div')
    pin.className = `pin ${busClass(bus)}`
    addLine(pin, 'plate', bus.id)
    pin.insertAdjacentHTML('beforeend', BUS_SVG)
    const popup = document.createElement('div')
    addLine(popup, '', `${bus.id}${bus.passed ? '（已過站）' : ''}`)
    addLine(popup, '', bus.passed ? lastStopText(bus) : mainText(bus))
    addReportLine(popup, '', bus)
    const icon = L.divIcon({ className: '', html: pin, iconSize: [84, 62], popupAnchor: [0, -28] })
    if (markers.has(bus.id)) markers.get(bus.id).setLatLng(bus.position).setIcon(icon).setPopupContent(popup)
    else markers.set(bus.id, L.marker(bus.position, { icon, pane: 'buses' }).bindPopup(popup).addTo(map))
  }
}

function addOfficialTime(arrivalLine) {
  const official = document.createElement('span')
  official.className = 'official-time'
  official.textContent = `台北等公車 ${officialText()}`
  arrivalLine.append(official)
}

function drawList(buses) {
  const list = document.getElementById('buses')
  list.replaceChildren()
  if (!buses.length) addLine(list, 'official', '目前沒有還沒到站的車')
  // 官方只給「下一班」的時間，放在最近一台有在跑的車旁邊；沒有車可放（或官方沒給分鐘數）才顯示在最上面
  const nextBus = buses.find((bus) => !bus.parked)
  const besideNextBus = officialSeconds >= 0 && officialSeconds !== null && nextBus && nextBus.lastStop !== target && nextBus.age <= STALE_SECONDS
  document.getElementById('official').textContent = besideNextBus ? '' : `台北等公車：${officialText()}`
  for (const bus of buses) {
    const card = document.createElement('button')
    card.type = 'button'
    card.className = `bus ${busClass(bus)}`
    addLine(card, 'main', mainText(bus))
    if (bus.lastStop !== target && bus.age <= STALE_SECONDS) addLine(card, 'arrival', arrivalText(bus))
    if (besideNextBus && bus === nextBus) addOfficialTime(card.lastChild)
    addLine(card, 'detail', `${bus.id}｜${lastStopText(bus)}`)
    addReportLine(card, 'detail', bus)
    if (bus.age > STALE_SECONDS) addLine(card, 'warning', '太久沒回報，位置可能不準')
    else if (bus.parked) addLine(card, 'warning', '超過 10 分鐘沒動或沒進站，可能在休息或還沒發車')
    else if (bus.stopped >= STOPPED_SECONDS) addLine(card, 'warning', `已經 ${minutesText(bus.stopped)}沒有移動`)
    card.addEventListener('click', () => {
      map.setView(bus.position, 15)
      markers.get(bus.id)?.openPopup()
    })
    list.append(card)
  }
}

function officialText() {
  if (officialSeconds === null) return '沒有資料'
  if (officialSeconds >= 0) return officialSeconds < 60 ? '進站中' : `${Math.floor(officialSeconds / 60)} 分鐘`
  const reasons = { '-1': '尚未發車', '-2': '交管不停靠', '-3': '末班車已過', '-4': '今日未營運' }
  return reasons[officialSeconds] ?? '沒有資料'
}

async function refresh() {
  try {
    const needEstimate = Date.now() - estimateFetchedAt >= ESTIMATE_REFRESH_MS
    const [busData, busEvents, estimates, taipeiBusData] = await Promise.all([
      load('GetBusData'),
      load('GetBusEvent'),
      needEstimate ? load('GetEstimateTime') : null,
      load('GetBusData', TAIPEI_BASE_URL).catch(() => null), // 只用來看路況，抓不到也不影響
    ])
    if (estimates) {
      const row = estimates.BusInfo.find((item) => String(item.StopID) === target.id && String(item.RouteID) === route.routeId)
      officialSeconds = row && row.EstimateTime !== null && row.EstimateTime !== '' ? Number(row.EstimateTime) : null
      estimateFetchedAt = Date.now()
    }
    collectTraffic([...busData.BusInfo, ...(taipeiBusData?.BusInfo ?? [])])
    const speeds = currentSpeeds()
    const isOurs = (item) => route.pathIds.includes(String(item.RouteID)) && item.GoBack === route.goBack
    const eventByBus = new Map(busEvents.BusInfo.filter(isOurs).map((event) => [event.BusID, event]))
    const buses = busData.BusInfo
      .filter((bus) => isOurs(bus) && bus.DutyStatus !== '2') // 2：已收班
      .map((bus) => describe(bus, eventByBus.get(bus.BusID), speeds))
    const coming = buses
      .filter((bus) => !bus.passed)
      .sort((a, b) => a.parked - b.parked || a.remaining - b.remaining)
    drawMarkers(buses)
    drawList(coming)
    if (updatedAt === null && coming.length) {
      map.fitBounds([[target.lat, target.lon], coming[0].position], { padding: [50, 50], maxZoom: 15 })
    }
    if (busData.EssentialInfo.UpdateTime !== sourceUpdateTime) {
      sourceUpdateTime = busData.EssentialInfo.UpdateTime
      updatedAt = Date.now()
    }
    updateFailed = false
  } catch (error) {
    console.error(error)
    updateFailed = true
  }
  tick()
}

// 等上一次抓完才排下一次，網路慢時才不會疊在一起
let timer
async function loop() {
  clearTimeout(timer)
  await refresh()
  clearTimeout(timer)
  if (!document.hidden) timer = setTimeout(loop, REFRESH_MS)
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(timer)
  else loop()
})
setInterval(tick, 1000)
loop()
