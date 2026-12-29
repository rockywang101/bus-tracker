const BASE_URL = 'https://tcgbusfs.blob.core.windows.net/ntpcbus/'
const REFRESH_MS = 20000 // 車機約每 20 秒回報一次
const ESTIMATE_REFRESH_MS = 60000 // 官方預估一分鐘才變一次，檔案又大，不用抓那麼勤
const STOPPED_METERS = 50 // GPS 會飄，移動不到這個距離就當作沒動
const STOPPED_SECONDS = 60
const STALE_SECONDS = 90
const AVERAGE_WINDOW_MS = 5 * 60 * 1000 // 平均時速看最近 5 分鐘；太短遇到塞車會大幅跳動
const MIN_AVERAGE_MS = 3 * 60 * 1000 // 至少累積 3 分鐘才推估
const KEEP_SAMPLES_MS = 15 * 60 * 1000
const MAX_OFF_ROAD_METERS = 300
const MIN_SPEED_KMH = 2 // 比這還慢，算出來的時間沒有意義
const STOP_LABEL_ZOOM = 15 // 放大到這個程度才顯示所有站名
const NOT_UPDATED_SECONDS = 60 // 超過這麼久沒更新，上方就變紅
const REMEMBER_EVENT_MS = 60 * 60 * 1000

const route = window.ROUTE
const stopById = new Map(route.stops.map((stop) => [stop.id, stop]))
const target = stopById.get(route.targetStopId)
const highway = window.HIGHWAY
const progressSamples = new Map() // 車號 → [{ at, remaining }]，國道段的剩餘里程紀錄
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

async function load(name) {
  const response = await fetch(`${BASE_URL}${name}.gz`, { cache: 'no-store' })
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

// 沿著道路到目標站還有幾公尺。這一段走了多少用兩站連線的比例估，其餘各段直接加總
function remainingByStops(position, lastStop, atStop) {
  const from = route.stops.indexOf(lastStop)
  const to = route.stops.indexOf(target)
  if (from >= to) return 0
  const next = route.stops[from + 1]
  const ratio = atStop ? 0 : projectToSegment(position, [lastStop.lat, lastStop.lon], [next.lat, next.lon]).ratio
  return route.stops.slice(from, to).reduce((sum, stop) => sum + stop.metersToNext, 0) - ratio * lastStop.metersToNext
}

// 國道段用實際道路座標算，比較準；車子不在這段路上時回傳 null
function remainingOnHighway(position) {
  let best = null
  let travelled = 0
  for (let index = 0; index < highway.path.length - 1; index++) {
    const { distance, ratio, length } = projectToSegment(position, highway.path[index], highway.path[index + 1])
    if (!best || distance < best.distance) best = { distance, travelled: travelled + ratio * length }
    travelled += length
  }
  return best.distance <= MAX_OFF_ROAD_METERS ? travelled - best.travelled : null
}
const highwayLength = remainingOnHighway(highway.path[0])

// 過了高公局之後，用最近幾分鐘的平均時速推估多久到。不在這段路上時回傳 null
function estimateArrival(busId, position, reportedAt, lastStop, event) {
  if (route.targetStopId !== highway.toStopId || lastStop.id !== highway.fromStopId || event?.CarOnStop === '1') {
    progressSamples.delete(busId)
    return null
  }
  const remaining = remainingOnHighway(position)
  if (remaining === null) return null
  let samples = progressSamples.get(busId)
  if (!samples) {
    // 剛打開網頁時還沒有位置紀錄，有離開高公局的時間就拿來當起點，不必等
    samples = event ? [{ at: parseTime(event.DataTime), remaining: highwayLength }] : []
    progressSamples.set(busId, samples)
  }
  if (!samples.length || reportedAt > samples.at(-1).at) samples.push({ at: reportedAt, remaining })
  while (reportedAt - samples[0].at > KEEP_SAMPLES_MS) samples.shift()

  const start = samples.findLast((sample) => reportedAt - sample.at >= AVERAGE_WINDOW_MS) ?? samples[0]
  const elapsed = reportedAt - start.at
  if (elapsed < MIN_AVERAGE_MS) return { remaining, seconds: null, speed: null }
  const speed = ((start.remaining - remaining) / elapsed) * 3600 // 公尺/毫秒 → 公里/小時
  if (speed < MIN_SPEED_KMH) return { remaining, seconds: null, speed }
  const secondsFromReport = remaining / (speed / 3.6)
  return { remaining, seconds: Math.max(0, secondsFromReport - (Date.now() - reportedAt) / 1000), speed }
}

function recallEvent(busId, event) {
  if (event && stopById.has(String(event.StopID))) {
    rememberedEvents.set(busId, event)
    return event
  }
  const remembered = rememberedEvents.get(busId)
  return remembered && Date.now() - parseTime(remembered.DataTime) < REMEMBER_EVENT_MS ? remembered : undefined
}

function describe(bus, latestEvent) {
  const event = recallEvent(bus.BusID, latestEvent)
  const position = [Number(bus.Latitude), Number(bus.Longitude)]
  const reportedAt = parseTime(bus.DataTime)
  const lastStop = event ? stopById.get(String(event.StopID)) : guessLastStop(position)
  const arrival = estimateArrival(bus.BusID, position, reportedAt, lastStop, event)
  return {
    id: bus.BusID,
    position,
    speed: Number(bus.Speed),
    lastStop,
    guessed: !event,
    arrival,
    atStop: event?.CarOnStop === '1',
    lastStopAt: event ? parseTime(event.DataTime) : null,
    remaining: arrival?.remaining ?? remainingByStops(position, lastStop, event?.CarOnStop === '1'),
    reportedAt,
    age: (Date.now() - reportedAt) / 1000,
    stopped: stoppedSeconds(bus.BusID, position, reportedAt),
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

function arrivalText({ seconds, speed }) {
  if (speed === null) return '推估計算中，約需 3 分鐘'
  if (seconds === null) return '推估：車子幾乎沒動，算不出來'
  return seconds < 60 ? '推估不到 1 分鐘到' : `推估約 ${Math.round(seconds / 60)} 分鐘到`
}

function busClass(bus) {
  if (bus.passed) return 'passed'
  if (bus.age > STALE_SECONDS) return 'stale'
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

function drawList(buses) {
  const list = document.getElementById('buses')
  list.replaceChildren()
  if (!buses.length) addLine(list, 'official', '目前沒有還沒到站的車')
  for (const bus of buses) {
    const card = document.createElement('button')
    card.type = 'button'
    card.className = `bus ${busClass(bus)}`
    addLine(card, 'main', mainText(bus))
    if (bus.arrival && bus.age <= STALE_SECONDS) {
      addLine(card, 'arrival', arrivalText(bus.arrival))
      if (bus.arrival.speed !== null) addLine(card, 'detail', `最近平均時速 ${Math.max(0, Math.round(bus.arrival.speed))}`)
    }
    addLine(card, 'detail', `${bus.id}｜${lastStopText(bus)}`)
    addReportLine(card, 'detail', bus)
    if (bus.age > STALE_SECONDS) addLine(card, 'warning', '太久沒回報，位置可能不準')
    else if (bus.stopped >= STOPPED_SECONDS) addLine(card, 'warning', `已經 ${minutesText(bus.stopped)}沒有移動`)
    card.addEventListener('click', () => {
      map.setView(bus.position, 15)
      markers.get(bus.id)?.openPopup()
    })
    list.append(card)
  }
}

function officialText() {
  if (officialSeconds === null) return '官方預估：沒有資料'
  if (officialSeconds >= 0) return `官方預估：${officialSeconds < 60 ? '不到 1 分鐘' : `${Math.floor(officialSeconds / 60)} 分鐘`}（僅供對照）`
  const reasons = { '-1': '尚未發車', '-2': '交管不停靠', '-3': '末班車已過', '-4': '今日未營運' }
  return `官方預估：${reasons[officialSeconds] ?? '沒有資料'}`
}

async function refresh() {
  try {
    const needEstimate = Date.now() - estimateFetchedAt >= ESTIMATE_REFRESH_MS
    const [busData, busEvents, estimates] = await Promise.all([
      load('GetBusData'),
      load('GetBusEvent'),
      needEstimate ? load('GetEstimateTime') : null,
    ])
    if (estimates) {
      const row = estimates.BusInfo.find((item) => String(item.StopID) === target.id && String(item.RouteID) === route.routeId)
      officialSeconds = row && row.EstimateTime !== null && row.EstimateTime !== '' ? Number(row.EstimateTime) : null
      estimateFetchedAt = Date.now()
    }
    const isOurs = (item) => route.pathIds.includes(String(item.RouteID)) && item.GoBack === route.goBack
    const eventByBus = new Map(busEvents.BusInfo.filter(isOurs).map((event) => [event.BusID, event]))
    const buses = busData.BusInfo
      .filter((bus) => isOurs(bus) && bus.DutyStatus !== '2') // 2：已收班
      .map((bus) => describe(bus, eventByBus.get(bus.BusID)))
    const coming = buses
      .filter((bus) => !bus.passed)
      .sort((a, b) => a.remaining - b.remaining)
    drawMarkers(buses)
    drawList(coming)
    document.getElementById('official').textContent = officialText()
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
