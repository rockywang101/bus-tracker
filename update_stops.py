"""重新產生站牌資料（站牌、站間道路距離與沿路座標）。站牌有異動時執行：

    python3 update_stops.py 925    → stops.js
    python3 update_stops.py 99     → routes/99/stops.js（813、805、藍18 同樣做法）
"""
import gzip
import json
import pathlib
import sys
import urllib.request

BASE_URL = "https://tcgbusfs.blob.core.windows.net/ntpcbus/"
# 路線 → 方向（0：去程、1：返程）、等車的站、輸出檔
ROUTES = {
    "925": ("0", "厚德派出所", "stops.js"),  # 林口往蘆洲
    "99": ("1", "臺北醫院", "routes/99/stops.js"),  # 板橋往新莊
    "813": ("1", "臺北醫院", "routes/813/stops.js"),  # 中和往五股
    "805": ("0", "臺北醫院(復興路)", "routes/805/stops.js"),  # 土城往五股，這個方向沒停思源路的臺北醫院
    "藍18": ("0", "臺北醫院", "routes/BL18/stops.js"),  # 中和往新莊
}
ROUTE_NAME = sys.argv[1] if len(sys.argv) > 1 else "925"
GO_BACK, TARGET_STOP, OUTPUT = ROUTES[ROUTE_NAME]


def load(name):
    raw = urllib.request.urlopen(f"{BASE_URL}{name}.gz", timeout=60).read()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8-sig"))["BusInfo"]


def load_road(stops):
    """沿著道路的座標，以及相鄰兩站之間的公尺數（OpenStreetMap 路網，OSRM 公開服務）"""
    points = ";".join(f"{stop['longitude']},{stop['latitude']}" for stop in stops)
    request = urllib.request.Request(
        f"https://router.project-osrm.org/route/v1/driving/{points}?overview=full&geometries=geojson",
        headers={"User-Agent": "bus-tracker"},
    )
    road = json.load(urllib.request.urlopen(request, timeout=60))["routes"][0]
    path = [[lat, lon] for lon, lat in road["geometry"]["coordinates"]]
    return path, [round(leg["distance"]) for leg in road["legs"]]


routes = [route for route in load("GetRoute") if route["nameZh"] == ROUTE_NAME]
route_id = str(routes[0]["Id"])
stops = sorted(
    (stop for stop in load("GetStop") if str(stop["routeId"]) == route_id and stop["goBack"] == GO_BACK),
    key=lambda stop: stop["seqNo"],
)
target = next(stop for stop in stops if stop["nameZh"] == TARGET_STOP)
path, meters_to_next = load_road(stops)
meters_to_next.append(0)  # 最後一站沒有下一站
config = {
    "routeName": ROUTE_NAME,
    "routeId": route_id,
    # 車輛資料用的是「附屬路線」代碼，一條路線會有好幾個
    "pathIds": sorted({str(route["pathAttributeId"]) for route in routes}),
    "goBack": GO_BACK,
    "destination": routes[0]["destinationZh" if GO_BACK == "0" else "departureZh"],
    "targetStopId": str(target["Id"]),
    "stops": [
        {
            "id": str(stop["Id"]),
            "seq": stop["seqNo"],
            "name": stop["nameZh"],
            "lat": float(stop["latitude"]),
            "lon": float(stop["longitude"]),
            "metersToNext": meters,
        }
        for stop, meters in zip(stops, meters_to_next)
    ],
    "path": path,
}
output = pathlib.Path(__file__).parent / OUTPUT
output.parent.mkdir(parents=True, exist_ok=True)
output.write_text("window.ROUTE = " + json.dumps(config, ensure_ascii=False) + ";\n", encoding="utf-8")
print(f"{ROUTE_NAME} 往{config['destination']}：{len(stops)} 站，目標 {TARGET_STOP}")
