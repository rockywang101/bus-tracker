const BASE_URL = 'https://tcgbusfs.blob.core.windows.net/ntpcbus/'
const REFRESH_MS = 20000 // 車機約每 20 秒回報一次
const ESTIMATE_REFRESH_MS = 60000 // 官方預估一分鐘才變一次，檔案又大，不用抓那麼勤
const STOPPED_METERS = 50 // GPS 會飄，移動不到這個距離就當作沒動
const STOPPED_SECONDS = 60
const STALE_SECONDS = 90
const REMEMBER_EVENT_MS = 60 * 60 * 1000

const route = window.ROUTE
const stopById = new Map(route.stops.map((stop) => [stop.id, stop]))
const target = stopById.get(route.targetStopId)
const anchors = new Map() // 車號 → 這台車目前停留的位置與開始時間，用來判斷有沒有在動
const rememberedEvents = new Map() // 官方的進、離站紀錄約 10 分鐘沒更新就會消失，國道那段常超過，要自己記住
const markers = new Map()
let officialSeconds = null
let estimateFetchedAt = 0
let lastSuccessAt = null

const map = L.map('map').setView([target.lat, target.lon], 13)
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map)
for (const stop of route.stops) {
  const isTarget = stop === target
  L.circleMarker([stop.lat, stop.lon], {
    radius: isTarget ? 10 : 4,
    color: isTarget ? '#b91c1c' : '#475569',
    fillColor: isTarget ? '#ef4444' : '#fff',
    fillOpacity: 1,
    weight: 2,
  }).bindTooltip(stop.name, { permanent: isTarget, direction: 'bottom', offset: [0, 8] }).addTo(map)
}
document.getElementById('title').textContent = `${route.routeName} 往${route.destination}｜${target.name}`

async function load(name) {
  const response = await fetch(`${BASE_URL}${name}.gz`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`${name} HTTP ${response.status}`)
  const stream = response.body.pipeThrough(new DecompressionStream('gzip'))
  return (await new Response(stream).json()).BusInfo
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

// 沒有進、離站紀錄時，用 GPS 找車子在哪兩站之間，回傳前一站。
// 路線有些地方會繞回附近，距離差不多時取比較前面的那段，寧可多顯示一台也不要誤判成已過站。
function guessLastStop([lat, lon]) {
  const metersPerLat = 110600
  const metersPerLon = 111320 * Math.cos((lat * Math.PI) / 180)
  const distances = route.stops.slice(0, -1).map((stop, index) => {
    const next = route.stops[index + 1]
    const x = (lon - stop.lon) * metersPerLon
    const y = (lat - stop.lat) * metersPerLat
    const segmentX = (next.lon - stop.lon) * metersPerLon
    const segmentY = (next.lat - stop.lat) * metersPerLat
    const ratio = (x * segmentX + y * segmentY) / (segmentX ** 2 + segmentY ** 2 || 1)
    const clamped = Math.min(1, Math.max(0, ratio))
    return Math.hypot(x - clamped * segmentX, y - clamped * segmentY)
  })
  const nearest = Math.min(...distances)
  return route.stops[distances.findIndex((distance) => distance <= nearest + 300)]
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
  return {
    id: bus.BusID,
    position,
    speed: Number(bus.Speed),
    lastStop,
    guessed: !event,
    atStop: event?.CarOnStop === '1',
    lastStopAt: event ? parseTime(event.DataTime) : null,
    meters: map.distance(position, [target.lat, target.lon]),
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
  const distance = `直線 ${distanceText(bus.meters)}`
  return stopsLeft === 1 ? `下一站就是｜${distance}` : `還有 ${stopsLeft} 站｜${distance}`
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
    pin.textContent = bus.id.split('-').pop()
    const popup = document.createElement('div')
    addLine(popup, '', `${bus.id}${bus.passed ? '（已過站）' : ''}`)
    addLine(popup, '', bus.passed ? lastStopText(bus) : mainText(bus))
    addLine(popup, '', `時速 ${bus.speed}｜${minutesText(bus.age)}前回報`)
    const icon = L.divIcon({ className: '', html: pin, iconSize: [46, 26] })
    if (markers.has(bus.id)) markers.get(bus.id).setLatLng(bus.position).setIcon(icon).setPopupContent(popup)
    else markers.set(bus.id, L.marker(bus.position, { icon }).bindPopup(popup).addTo(map))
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
    addLine(card, 'detail', `${bus.id}｜${lastStopText(bus)}`)
    addLine(card, 'detail', `時速 ${bus.speed}｜${minutesText(bus.age)}前回報`)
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
  const status = document.getElementById('status')
  try {
    const needEstimate = Date.now() - estimateFetchedAt >= ESTIMATE_REFRESH_MS
    const [busData, busEvents, estimates] = await Promise.all([
      load('GetBusData'),
      load('GetBusEvent'),
      needEstimate ? load('GetEstimateTime') : null,
    ])
    if (estimates) {
      const row = estimates.find((item) => String(item.StopID) === target.id && String(item.RouteID) === route.routeId)
      officialSeconds = row && row.EstimateTime !== null && row.EstimateTime !== '' ? Number(row.EstimateTime) : null
      estimateFetchedAt = Date.now()
    }
    const isOurs = (item) => route.pathIds.includes(String(item.RouteID)) && item.GoBack === route.goBack
    const eventByBus = new Map(busEvents.filter(isOurs).map((event) => [event.BusID, event]))
    const buses = busData
      .filter((bus) => isOurs(bus) && bus.DutyStatus !== '2') // 2：已收班
      .map((bus) => describe(bus, eventByBus.get(bus.BusID)))
    const coming = buses
      .filter((bus) => !bus.passed)
      .sort((a, b) => b.lastStop.seq - a.lastStop.seq || a.meters - b.meters)
    drawMarkers(buses)
    drawList(coming)
    document.getElementById('official').textContent = officialText()
    if (lastSuccessAt === null && coming.length) {
      map.fitBounds([[target.lat, target.lon], coming[0].position], { padding: [50, 50], maxZoom: 15 })
    }
    lastSuccessAt = Date.now()
    status.className = ''
    status.textContent = `更新於 ${new Date().toLocaleTimeString('zh-TW', { hour12: false })}，每 20 秒更新`
  } catch (error) {
    console.error(error)
    status.className = 'error'
    status.textContent = lastSuccessAt === null
      ? '讀不到公車資料，20 秒後重試'
      : `更新失敗，畫面是 ${minutesText((Date.now() - lastSuccessAt) / 1000)}前的資料`
  }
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
loop()
