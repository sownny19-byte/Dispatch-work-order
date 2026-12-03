// eval-map.js — 改善成果地圖模組 (與道路考評成果雙向連動)
// System Designed by Sownny © 2026
window.initEvalMap = function(ctx) {
  const { isCloudEnabled, fbCollection, fbSetDoc, fbGetDocs, fbDeleteDoc, fbDoc, fbOnSnapshot, reportCloudError } = ctx;

    /* =====================================================================
       內建「改善成果地圖」模組 (與「道路考評成果」數量統計與明細全面雙向連動)
       功能：1) 導覽高亮連動  2) 道路考評成果「數量統計 / 改善成果地圖」雙分頁
             3) 各考評類別即時連動已完工派工單、自訂顏色與點/線型態、互動標註與拖曳微調
             4) 線上街道底圖（OpenStreetMap / CARTO 深色夜間）＋ 實際 OSM 桃園市與 13 區界線
       資料集合：mapFeatures / mapStyles / mapRoads (離線時自動改用本地暫存)
       ===================================================================== */
    (() => {
      const W = window;
      const $ = id => document.getElementById(id);
      const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const PAL = ['#e5484d', '#f59f00', '#2f9e44', '#1971c2', '#9c36b5', '#0ca678', '#e8590c', '#495057', '#d6336c', '#1098ad'];
      // 所有登入使用者皆可編輯改善成果地圖資訊；道路 GIS 底圖由系統管理員/機關/監造或所有登入者維護
      const canEdit = () => Boolean(W.currentUser);
      const uid = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

      // 連動左側選單高亮狀態與道路考評成果頁面初始化
      const oShow = W.showSection;
      W.showSection = function(secName) {
        const r = oShow?.apply(this, arguments);
        document.querySelectorAll('#sidebar nav button').forEach(b =>
          b.classList.toggle('nav-active', (b.getAttribute('onclick') || '').includes(`'${secName}'`))
        );
        if (secName === 'eval-stats') afterOpenEval();
        return r;
      };

      // 資料層：雲端 Firestore（單次讀取 + 本地快取節流，避免 onSnapshot 重複消耗每日 5 萬次免費讀取） / 離線 localStorage
      const cloud = () => Boolean(isCloudEnabled && W.db);
      const LS = { mapFeatures: [], mapStyles: [], mapRoads: [], mapBoundaries: [] };
      const LL = {};
      const _colFetchedAt = {};
      const _colInflight = {};
      const COL_CACHE_TTL_MS = 10 * 60 * 1000; // 10 分鐘內優先使用本地快取，可點「同步雲端」手動更新
      try {
        const d = JSON.parse(localStorage.getItem('tyDispatchMap') || '{}');
        LS.mapFeatures = d.f || [];
        LS.mapStyles = d.s || [];
        LS.mapRoads = d.r || [];
      } catch (e) {}
      const saveLS = () => {
        try {
          localStorage.setItem('tyDispatchMap', JSON.stringify({
            f: LS.mapFeatures,
            s: LS.mapStyles,
            r: LS.mapRoads
          }));
        } catch (e) {}
      };
      const notify = c => (LL[c] || []).forEach(f => f([...(LS[c] || [])]));

      async function fetchColOnce(col, force = false) {
        if (!cloud()) {
          notify(col);
          return [...(LS[col] || [])];
        }
        const now = Date.now();
        if (!force && LS[col] && LS[col].length > 0 && _colFetchedAt[col] && (now - _colFetchedAt[col] < COL_CACHE_TTL_MS)) {
          notify(col);
          return [...LS[col]];
        }
        if (_colInflight[col]) return _colInflight[col];
        _colInflight[col] = (async () => {
          try {
            const snap = await fbGetDocs(fbCollection(W.db, col));
            const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            LS[col] = rows;
            _colFetchedAt[col] = Date.now();
            if (col !== 'mapBoundaries') saveLS();
            notify(col);
            return rows;
          } catch (e) {
            reportCloudError(`讀取地圖資料(${col})`, e);
            notify(col);
            return [...(LS[col] || [])];
          } finally {
            delete _colInflight[col];
          }
        })();
        return _colInflight[col];
      }

      function sub(col, fn) {
        if (!LS[col]) LS[col] = [];
        LL[col] = LL[col] || [];
        LL[col].push(fn);
        fn([...LS[col]]);
        if (cloud()) {
          fetchColOnce(col, false);
        }
      }

      async function put(col, id, o) {
        try {
          if (cloud()) {
            await fbSetDoc(fbDoc(W.db, col, id), o);
          }
          if (!LS[col]) LS[col] = [];
          const i = LS[col].findIndex(x => x.id === id);
          const r = { id, ...o };
          i < 0 ? LS[col].push(r) : (LS[col][i] = r);
          if (col !== 'mapBoundaries') saveLS();
          notify(col);
          return true;
        } catch (e) {
          W.customAlert?.('儲存失敗：' + (e.code || e.message), 'error');
          return false;
        }
      }
      async function del(col, id) {
        try {
          if (cloud()) {
            await fbDeleteDoc(fbDoc(W.db, col, id));
          }
          if (LS[col]) {
            LS[col] = LS[col].filter(x => x.id !== id);
            if (col !== 'mapBoundaries') saveLS();
            notify(col);
          }
          return true;
        } catch (e) {
          W.customAlert?.('刪除失敗：' + (e.code || e.message), 'error');
          return false;
        }
      }

      // 地圖狀態與類別（直接連動「道路考評成果」篩選條件與考評項目）
      let F = [], S = {}, R = [], on = {}, expanded = {};
      let V = { x: 121.22, y: 24.95, z: 2400 };
      let dirty = 1, inited = false, fitted = false, sel = null, drawCtx = null, pts = [], cw = 0, ch = 0;
      let hoverLL = null;
      let searchPin = null; // { lat, lng, label }

      // 底圖來源（OpenStreetMap 街道圖磚 ＋ 多種單色純淨底色風格）
      const TILE_CACHE = new Map();
      const TILE_SOURCES = {
        osmStandard: {
          name: 'OpenStreetMap',
          url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
          alpha: 0.94,
          bg: '#f1f5f9',
          dark: false,
          cityStroke: 'rgba(67, 56, 202, 0.88)',
          distStroke: 'rgba(79, 70, 229, 0.55)',
          labelBg: 'rgba(255, 255, 255, 0.85)',
          labelText: '#312e81',
          attr: '© OpenStreetMap contributors'
        },
        darkNight: {
          name: '深色夜間',
          url: null,
          bg: '#0b1120',
          dark: true,
          cityStroke: 'rgba(56, 189, 248, 0.92)',
          distStroke: 'rgba(147, 197, 253, 0.52)',
          labelBg: 'rgba(15, 23, 42, 0.82)',
          labelText: '#e0f2fe',
          attr: '© OpenStreetMap contributors (Boundary)'
        },
        minimalWhite: {
          name: '純白極簡',
          url: null,
          bg: '#ffffff',
          dark: false,
          cityStroke: 'rgba(30, 41, 59, 0.85)',
          distStroke: 'rgba(100, 116, 139, 0.48)',
          labelBg: 'rgba(255, 255, 255, 0.88)',
          labelText: '#1e293b',
          attr: '© OpenStreetMap contributors (Boundary)'
        },
        mujiGray: {
          name: '淺灰無印',
          url: null,
          bg: '#f2f0eb',
          dark: false,
          cityStroke: 'rgba(87, 83, 78, 0.85)',
          distStroke: 'rgba(120, 113, 108, 0.48)',
          labelBg: 'rgba(250, 248, 245, 0.88)',
          labelText: '#44403c',
          attr: '© OpenStreetMap contributors (Boundary)'
        },
        blueprint: {
          name: '工程藍圖',
          url: null,
          bg: '#0f2942',
          dark: true,
          cityStroke: 'rgba(125, 211, 252, 0.95)',
          distStroke: 'rgba(56, 189, 248, 0.5)',
          labelBg: 'rgba(12, 36, 59, 0.85)',
          labelText: '#bae6fd',
          attr: '© OpenStreetMap contributors (Boundary)'
        },
        warmSand: {
          name: '暖沙護眼',
          url: null,
          bg: '#f8f3e6',
          dark: false,
          cityStroke: 'rgba(146, 64, 14, 0.82)',
          distStroke: 'rgba(180, 83, 9, 0.42)',
          labelBg: 'rgba(255, 251, 235, 0.88)',
          labelText: '#78350f',
          attr: '© OpenStreetMap contributors (Boundary)'
        }
      };
      let tileMode = localStorage.getItem('tyDispatchTileMode') || 'osmStandard';
      if (tileMode === 'cartoDark') tileMode = 'darkNight';
      if (!TILE_SOURCES[tileMode]) tileMode = 'osmStandard';

      // =========================================================================
      // 桃園市與 13 個行政區「實際 OpenStreetMap 邊界線」自動抓取與本地快取
      // =========================================================================
      const OSM_BOUNDS_CACHE_KEY = 'tyDispatchOsmBoundsV3';
      const OSM_BOUNDS_TTL_MS = 30 * 24 * 3600 * 1000; // 快取 30 天
      const TAOYUAN_13_NAMES = ['桃園區', '中壢區', '大溪區', '楊梅區', '蘆竹區', '大園區', '龜山區', '八德區', '龍潭區', '平鎮區', '新屋區', '觀音區', '復興區'];
      const DISTRICT_LABEL_CENTERS = {
        '桃園區': [24.9936, 121.3010],
        '中壢區': [24.9650, 121.2150],
        '平鎮區': [24.9180, 121.2120],
        '八德區': [24.9480, 121.2880],
        '楊梅區': [24.9080, 121.1450],
        '蘆竹區': [25.0550, 121.2850],
        '大園區': [25.0640, 121.2020],
        '龜山區': [25.0150, 121.3650],
        '龍潭區': [24.8640, 121.2120],
        '大溪區': [24.8800, 121.2980],
        '觀音區': [25.0250, 121.1080],
        '新屋區': [24.9720, 121.0880],
        '復興區': [24.7650, 121.3750]
      };
      // osmBounds 結構：{ citySegs: [[[lat,lng],...]], cityPolys: [[[lat,lng],...]], districts: [{ name, label:[lat,lng], segs: [[[lat,lng],...]] }] }
      let osmBounds = null;
      let osmBoundsState = 'idle'; // idle | loading | ready | error
      let showDistrictBorders = localStorage.getItem('tyDispatchShowDistBorders') !== '0';

      // 匯入道路底圖樣式設定（支援顯示開關、自訂顏色、透明度與線寬倍率，同步儲存於 mapStyles/_roadBaseStyle）
      const ROAD_STYLE_DOC_ID = '_roadBaseStyle';
      const DEFAULT_ROAD_STYLE = { visible: true, useCustomColor: false, color: '#64748b', alpha: 0.45, widthScale: 1 };
      function getRoadStyle() {
        const s = S[ROAD_STYLE_DOC_ID];
        if (s) return { ...DEFAULT_ROAD_STYLE, ...s };
        try {
          const cached = JSON.parse(localStorage.getItem('tyDispatchRoadStyle') || 'null');
          if (cached && typeof cached === 'object') return { ...DEFAULT_ROAD_STYLE, ...cached };
        } catch (e) {}
        return { ...DEFAULT_ROAD_STYLE };
      }
      function hexToRgba(hex, alpha) {
        const m = String(hex || '').replace('#', '').match(/^([0-9a-f]{3}|[0-9a-f]{6})$/i);
        if (!m) return `rgba(100, 116, 139, ${alpha})`;
        let h = m[1];
        if (h.length === 3) h = h.split('').map(c => c + c).join('');
        const r = parseInt(h.slice(0, 2), 16);
        const g = parseInt(h.slice(2, 4), 16);
        const b = parseInt(h.slice(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${Math.max(0.05, Math.min(1, alpha)).toFixed(2)})`;
      }

      // Douglas-Peucker 折線簡化（保留 OSM 精準線型同時縮小快取體積）
      function simplifyLine(ptsArr, tol) {
        if (!ptsArr || ptsArr.length <= 2) return ptsArr || [];
        const sqTol = tol * tol;
        const getSqSegDist = (p, a, b) => {
          let x = a[0], y = a[1], dx = b[0] - x, dy = b[1] - y;
          if (dx !== 0 || dy !== 0) {
            const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
            if (t > 1) { x = b[0]; y = b[1]; }
            else if (t > 0) { x += dx * t; y += dy * t; }
          }
          dx = p[0] - x; dy = p[1] - y;
          return dx * dx + dy * dy;
        };
        const keep = new Uint8Array(ptsArr.length);
        keep[0] = 1;
        keep[ptsArr.length - 1] = 1;
        const stack = [[0, ptsArr.length - 1]];
        while (stack.length) {
          const [first, last] = stack.pop();
          let maxSq = 0, idx = 0;
          for (let i = first + 1; i < last; i++) {
            const sq = getSqSegDist(ptsArr[i], ptsArr[first], ptsArr[last]);
            if (sq > maxSq) { maxSq = sq; idx = i; }
          }
          if (maxSq > sqTol) {
            keep[idx] = 1;
            stack.push([first, idx], [idx, last]);
          }
        }
        const out = [];
        for (let i = 0; i < ptsArr.length; i++) {
          if (keep[i]) out.push([+ptsArr[i][0].toFixed(5), +ptsArr[i][1].toFixed(5)]);
        }
        return out;
      }

      // 將相鄰的 OSM way 串接成連續折線，讓虛線與轉角更平滑
      function stitchSegments(rawSegs) {
        const pool = rawSegs.filter(s => s && s.length >= 2).map(s => s.map(p => [p[0], p[1]]));
        const result = [];
        const samePt = (a, b) => Math.abs(a[0] - b[0]) < 1e-5 && Math.abs(a[1] - b[1]) < 1e-5;
        while (pool.length) {
          let chain = pool.shift();
          let merged = true;
          while (merged) {
            merged = false;
            for (let i = 0; i < pool.length; i++) {
              const s = pool[i];
              const cHead = chain[0], cTail = chain[chain.length - 1];
              const sHead = s[0], sTail = s[s.length - 1];
              if (samePt(cTail, sHead)) {
                chain.push(...s.slice(1));
                pool.splice(i, 1); merged = true; break;
              } else if (samePt(cTail, sTail)) {
                chain.push(...s.slice(0, -1).reverse());
                pool.splice(i, 1); merged = true; break;
              } else if (samePt(cHead, sTail)) {
                chain = [...s.slice(0, -1), ...chain];
                pool.splice(i, 1); merged = true; break;
              } else if (samePt(cHead, sHead)) {
                chain = [...s.slice(1).reverse(), ...chain];
                pool.splice(i, 1); merged = true; break;
              }
            }
          }
          result.push(simplifyLine(chain, 0.00012));
        }
        return result;
      }

      // 從本地快取或 Overpass API 載入實際 OpenStreetMap 縣市與 13 區界線
      async function loadOsmBoundaries(forceRefresh = false) {
        if (osmBoundsState === 'loading') return;
        if (!forceRefresh) {
          try {
            const cached = JSON.parse(localStorage.getItem(OSM_BOUNDS_CACHE_KEY) || 'null');
            if (cached && cached.citySegs && Array.isArray(cached.districts) && cached.districts.length >= 10 && (Date.now() - (cached.ts || 0) < OSM_BOUNDS_TTL_MS)) {
              osmBounds = cached;
              osmBoundsState = 'ready';
              dirty = 1;
              return;
            }
          } catch (e) {}
        }

        osmBoundsState = 'loading';
        dirty = 1;
        const query = `[out:json][timeout:25];
(
  relation["boundary"="administrative"]["admin_level"="4"]["name"="桃園市"];
  relation["boundary"="administrative"]["admin_level"~"^(6|7|8)$"]["name"~"^(${TAOYUAN_13_NAMES.join('|')})$"](24.55,120.95,25.15,121.55);
);
out geom;`;
        const endpoints = [
          'https://overpass-api.de/api/interpreter',
          'https://overpass.kumi.systems/api/interpreter'
        ];

        let json = null;
        for (const ep of endpoints) {
          try {
            const res = await fetch(ep, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
              body: 'data=' + encodeURIComponent(query)
            });
            if (res.ok) {
              json = await res.json();
              if (json && Array.isArray(json.elements) && json.elements.length > 0) break;
            }
          } catch (e) {}
        }

        if (!json || !Array.isArray(json.elements) || !json.elements.length) {
          osmBoundsState = 'error';
          dirty = 1;
          return;
        }

        let citySegs = [];
        const distMapByName = new Map();

        for (const el of json.elements) {
          if (el.type !== 'relation' || !el.tags || !Array.isArray(el.members)) continue;
          const name = String(el.tags.name || '').trim();
          const rawWays = [];
          let labelPt = null;
          for (const m of el.members) {
            if (m.type === 'way' && m.role !== 'inner' && Array.isArray(m.geometry) && m.geometry.length >= 2) {
              rawWays.push(m.geometry.map(g => [g.lat, g.lon]));
            } else if (m.type === 'node' && (m.role === 'label' || m.role === 'admin_centre') && isFinite(m.lat) && isFinite(m.lon)) {
              labelPt = [m.lat, m.lon];
            }
          }
          if (!rawWays.length) continue;
          const stitched = stitchSegments(rawWays);
          if (name === '桃園市' && String(el.tags.admin_level) === '4') {
            citySegs = stitched;
          } else if (TAOYUAN_13_NAMES.includes(name) && !distMapByName.has(name)) {
            distMapByName.set(name, {
              name,
              label: DISTRICT_LABEL_CENTERS[name] || labelPt || stitched[0][0],
              segs: stitched
            });
          }
        }

        const districts = TAOYUAN_13_NAMES.map(n => distMapByName.get(n)).filter(Boolean);
        if (citySegs.length || districts.length) {
          // 建構閉合的桃園市多邊形環，供匯入道路時進行境內/境外空間裁切過濾
          const cityPolys = buildClosedRings(citySegs);
          osmBounds = { citySegs, cityPolys, districts, ts: Date.now() };
          osmBoundsState = 'ready';
          try {
            localStorage.setItem(OSM_BOUNDS_CACHE_KEY, JSON.stringify(osmBounds));
          } catch (e) {}
        } else {
          osmBoundsState = 'error';
        }
        dirty = 1;
      }

      // 將串接後的縣市邊界折線閉合成多邊形環（供點在多邊形內判斷）
      function buildClosedRings(segs) {
        const rings = [];
        for (const seg of (segs || [])) {
          if (!seg || seg.length < 4) continue;
          const first = seg[0], last = seg[seg.length - 1];
          const d = Math.hypot(first[0] - last[0], first[1] - last[1]);
          if (d < 0.02) {
            const ring = [...seg];
            if (first[0] !== last[0] || first[1] !== last[1]) ring.push([first[0], first[1]]);
            rings.push(ring);
          }
        }
        return rings;
      }

      // 射線法判斷單一座標點 [lat, lng] 是否位於桃園市境內
      function isPointInTaoyuan(lat, lng) {
        // 1. 粗略外接矩形快速排除明顯外縣市（新竹、新北、宜蘭外圍）
        if (lat < 24.58 || lat > 25.13 || lng < 120.98 || lng > 121.48) return false;
        // 2. 若已載入實際 OSM 桃園市閉合邊界多邊形，使用精準多邊形包含判定（Even-Odd Rule）
        const polys = osmBounds?.cityPolys?.length ? osmBounds.cityPolys : buildClosedRings(osmBounds?.citySegs);
        if (polys && polys.length > 0) {
          let inside = false;
          for (const ring of polys) {
            for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
              const yi = ring[i][0], xi = ring[i][1];
              const yj = ring[j][0], xj = ring[j][1];
              const intersect = ((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi);
              if (intersect) inside = !inside;
            }
          }
          return inside;
        }
        // 3. 備援：若無網路無法抓取 OSM 邊界，使用桃園市近似行政區多邊形
        const fallbackPoly = [
          [25.125, 121.255], [25.095, 121.315], [25.068, 121.388], [25.025, 121.412],
          [24.985, 121.375], [24.955, 121.345], [24.885, 121.365], [24.835, 121.435],
          [24.755, 121.455], [24.645, 121.435], [24.588, 121.385], [24.635, 121.325],
          [24.725, 121.285], [24.795, 121.265], [24.825, 121.185], [24.885, 121.115],
          [24.925, 121.055], [24.938, 120.985], [24.985, 121.012], [25.045, 121.065],
          [25.085, 121.155], [25.125, 121.255]
        ];
        let inside = false;
        for (let i = 0, j = fallbackPoly.length - 1; i < fallbackPoly.length; j = i++) {
          const yi = fallbackPoly[i][0], xi = fallbackPoly[i][1];
          const yj = fallbackPoly[j][0], xj = fallbackPoly[j][1];
          const intersect = ((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi);
          if (intersect) inside = !inside;
        }
        return inside;
      }

      // 將一條道路座標序列裁切為僅保留「桃園市境內」的連續線段（跨縣市邊界道路會自動在市界處切斷）
      function clipCoordsToTaoyuan(latLngList) {
        const subSegs = [];
        let cur = [];
        for (let i = 0; i < latLngList.length; i++) {
          const pt = latLngList[i];
          if (isPointInTaoyuan(pt[0], pt[1])) {
            cur.push(pt);
          } else {
            if (cur.length >= 2) subSegs.push(cur);
            cur = [];
          }
        }
        if (cur.length >= 2) subSegs.push(cur);
        return subSegs;
      }

      // TWD97 (TM2 121分帶) 轉 WGS84 經緯度座標，供匯入 TWD97 GeoJSON 道路資料時自動轉換
      function tw(x, y) {
        const a = 6378137.0, b = 6356752.314245, lon0 = 121 * Math.PI / 180, k0 = 0.9999, dx = 250000;
        const e = Math.sqrt(1 - (b * b) / (a * a)), e2 = (e * e) / (1 - e * e);
        const M = y / k0;
        const mu = M / (a * (1 - Math.pow(e, 2) / 4 - 3 * Math.pow(e, 4) / 64 - 5 * Math.pow(e, 6) / 256));
        const e1 = (1 - Math.sqrt(1 - e * e)) / (1 + Math.sqrt(1 - e * e));
        const J1 = 3 * e1 / 2 - 27 * Math.pow(e1, 3) / 32;
        const J2 = 21 * Math.pow(e1, 2) / 16 - 55 * Math.pow(e1, 4) / 32;
        const J3 = 151 * Math.pow(e1, 3) / 96;
        const J4 = 1097 * Math.pow(e1, 4) / 512;
        const fp = mu + J1 * Math.sin(2 * mu) + J2 * Math.sin(4 * mu) + J3 * Math.sin(6 * mu) + J4 * Math.sin(8 * mu);
        const C1 = e2 * Math.pow(Math.cos(fp), 2);
        const T1 = Math.pow(Math.tan(fp), 2);
        const R1 = a * (1 - e * e) / Math.pow(1 - Math.pow(e * Math.sin(fp), 2), 1.5);
        const N1 = a / Math.sqrt(1 - Math.pow(e * Math.sin(fp), 2));
        const D = (x - dx) / (N1 * k0);
        const Q1 = N1 * Math.tan(fp) / R1;
        const Q2 = (D * D) / 2;
        const Q3 = (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * e2) * Math.pow(D, 4) / 24;
        const Q4 = (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 3 * C1 * C1 - 252 * e2) * Math.pow(D, 6) / 720;
        const lat = (fp - Q1 * (Q2 - Q3 + Q4)) * 180 / Math.PI;
        const Q5 = D;
        const Q6 = (1 + 2 * T1 + C1) * Math.pow(D, 3) / 6;
        const Q7 = (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * e2 + 24 * T1 * T1) * Math.pow(D, 5) / 120;
        const lng = (lon0 + (Q5 - Q6 + Q7) / Math.cos(fp)) * 180 / Math.PI;
        return [lng, lat];
      }

      // 將扁平經緯度陣列 [lng0, lat0, lng1, lat1, ...] 加入道路圖層並計算外接矩形
      function addRoad(p, lvl = 2) {
        if (!Array.isArray(p) || p.length < 4) return;
        let lo0 = 1e9, lo1 = -1e9, la0 = 1e9, la1 = -1e9;
        for (let i = 0; i < p.length - 1; i += 2) {
          const lo = p[i], la = p[i + 1];
          if (!isFinite(lo) || !isFinite(la)) continue;
          if (lo < lo0) lo0 = lo;
          if (lo > lo1) lo1 = lo;
          if (la < la0) la0 = la;
          if (la > la1) la1 = la;
        }
        if (lo0 <= lo1 && la0 <= la1) {
          R.push({ p, l: lvl, b: [lo0, lo1, la0, la1] });
        }
      }

      const MAP_THEMES = {
        minimalWhite: {
          name: '純白極簡風',
          bg: '#ffffff',
          grid: false,
          gridColor: '#f1f5f9',
          gridText: '#94a3b8',
          roadPrimary: '#cbd5e1',
          roadSecondary: '#e2e8f0',
          roadTertiary: '#f1f5f9',
          roadBase: '#cbd5e1'
        },
        mujiGray: {
          name: '淺灰無印風',
          bg: '#f5f4f0',
          grid: false,
          gridColor: '#e7e5df',
          gridText: '#a8a29e',
          roadPrimary: '#b8b2a6',
          roadSecondary: '#d2cdc2',
          roadTertiary: '#e2ded5',
          roadBase: '#c2bcb0'
        },
        darkWarRoom: {
          name: '暗色戰情室風',
          bg: '#0b1120',
          grid: true,
          gridColor: '#1e293b',
          gridText: '#64748b',
          roadPrimary: '#475569',
          roadSecondary: '#334155',
          roadTertiary: '#1e293b',
          roadBase: '#334155'
        },
        blueprint: {
          name: '工程藍圖風',
          bg: '#0f2942',
          grid: true,
          gridColor: '#1d4ed844',
          gridText: '#60a5fa',
          roadPrimary: '#38bdf8',
          roadSecondary: '#0284c7',
          roadTertiary: '#0369a1',
          roadBase: '#0284c7'
        },
        classicCadastre: {
          name: '經典圖資灰藍風',
          bg: '#eef2f7',
          grid: true,
          gridColor: '#dde4ee',
          gridText: '#94a3b8',
          roadPrimary: '#64748b',
          roadSecondary: '#8793a6',
          roadTertiary: '#aab4c4',
          roadBase: '#8793a6'
        },
        warmSand: {
          name: '暖沙護眼風',
          bg: '#faf6ee',
          grid: false,
          gridColor: '#ede4d3',
          gridText: '#a18e74',
          roadPrimary: '#c4b092',
          roadSecondary: '#d9cab3',
          roadTertiary: '#e8decb',
          roadBase: '#cbb89d'
        }
      };
      let mapTheme = localStorage.getItem('tyDispatchMapTheme') || 'minimalWhite';
      if (!MAP_THEMES[mapTheme]) mapTheme = 'minimalWhite';
      const K = Math.cos(24.95 * Math.PI / 180);
      const items = () => W.evalItems || [];
      const isLayerOn = id => on[id] !== false;

      // Web Mercator 瓦片換算與非同步載入（支援 OpenStreetMap 與 CARTO 深色夜間）
      function latLngToTileXY(lat, lng, z) {
        const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
        const rad = clampedLat * Math.PI / 180;
        const n = Math.pow(2, z);
        const x = (lng + 180) / 360 * n;
        const y = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n;
        return { x, y };
      }
      function tileXYToLatLng(x, y, z) {
        const n = Math.pow(2, z);
        const lng = x / n * 360 - 180;
        const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n)));
        const lat = latRad * 180 / Math.PI;
        return { lat, lng };
      }
      function getZoomLevelFromScale() {
        const degPx = Math.max(100, K * V.z);
        const zRaw = Math.log2(degPx * 256 / 360);
        return Math.max(8, Math.min(18, Math.round(zRaw)));
      }
      function getTileImage(modeKey, z, x, y) {
        const srcCfg = TILE_SOURCES[modeKey];
        if (!srcCfg || !srcCfg.url) return null;
        const key = `${modeKey}|${z}|${x}|${y}`;
        if (TILE_CACHE.has(key)) {
          const entry = TILE_CACHE.get(key);
          return entry.loaded ? entry.img : null;
        }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        const entry = { img, loaded: false, failed: false };
        TILE_CACHE.set(key, entry);
        img.onload = () => {
          entry.loaded = true;
          dirty = 1;
        };
        img.onerror = () => {
          entry.failed = true;
        };
        img.src = srcCfg.url.replace('{z}', z).replace('{x}', x).replace('{y}', y);
        return null;
      }

      function drawTileLayer(lo0, la1, lo1, la0) {
        const cfg = TILE_SOURCES[tileMode];
        if (!cfg || !cfg.url || !cw || !ch) return;
        const z = getZoomLevelFromScale();
        const tl = latLngToTileXY(la1, lo0, z);
        const br = latLngToTileXY(la0, lo1, z);
        const maxTile = Math.pow(2, z);
        const xStart = Math.max(0, Math.floor(tl.x));
        const xEnd = Math.min(maxTile - 1, Math.floor(br.x));
        const yStart = Math.max(0, Math.floor(tl.y));
        const yEnd = Math.min(maxTile - 1, Math.floor(br.y));
        if ((xEnd - xStart + 1) * (yEnd - yStart + 1) > 120) return;

        cx.save();
        cx.globalAlpha = cfg.alpha ?? 0.94;
        for (let tx = xStart; tx <= xEnd; tx++) {
          for (let ty = yStart; ty <= yEnd; ty++) {
            const img = getTileImage(tileMode, z, tx, ty);
            if (!img) continue;
            const nw = tileXYToLatLng(tx, ty, z);
            const se = tileXYToLatLng(tx + 1, ty + 1, z);
            const px0 = X(nw.lng);
            const py0 = Y(nw.lat);
            const px1 = X(se.lng);
            const py1 = Y(se.lat);
            cx.drawImage(img, px0, py0, px1 - px0, py1 - py0);
          }
        }
        cx.restore();
      }

      // 繪製實際 OpenStreetMap 桃園市外圍縣市界線與 13 行政區界線
      function drawTaoyuanBoundary() {
        const srcCfg = TILE_SOURCES[tileMode] || TILE_SOURCES.osmStandard;
        const isDark = Boolean(srcCfg.dark);

        if (!osmBounds) {
          if (osmBoundsState === 'loading') {
            cx.save();
            cx.fillStyle = isDark ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.9)';
            cx.fillRect(cw / 2 - 125, ch - 34, 250, 22);
            cx.fillStyle = srcCfg.labelText || (isDark ? '#93c5fd' : '#4338ca');
            cx.font = 'bold 11px sans-serif';
            cx.textAlign = 'center';
            cx.fillText('正在載入 OpenStreetMap 實際縣市與 13 區界線⋯', cw / 2, ch - 19);
            cx.restore();
          }
          return;
        }

        cx.save();
        cx.lineJoin = 'round';
        cx.lineCap = 'round';

        // 1. 13 行政區實際邊界線
        if (showDistrictBorders && Array.isArray(osmBounds.districts)) {
          cx.strokeStyle = srcCfg.distStroke || (isDark ? 'rgba(147, 197, 253, 0.58)' : 'rgba(79, 70, 229, 0.55)');
          cx.lineWidth = 1.4;
          cx.setLineDash([4, 3]);
          for (const d of osmBounds.districts) {
            if (!Array.isArray(d.segs)) continue;
            for (const seg of d.segs) {
              if (seg.length < 2) continue;
              cx.beginPath();
              seg.forEach(([lat, lng], idx) => {
                const px = X(lng), py = Y(lat);
                idx === 0 ? cx.moveTo(px, py) : cx.lineTo(px, py);
              });
              cx.stroke();
            }
          }
          cx.setLineDash([]);
        }

        // 2. 桃園市縣市實際邊界線（較粗長虛線凸顯全市界）
        if (Array.isArray(osmBounds.citySegs) && osmBounds.citySegs.length) {
          cx.strokeStyle = srcCfg.cityStroke || (isDark ? 'rgba(56, 189, 248, 0.92)' : 'rgba(67, 56, 202, 0.88)');
          cx.lineWidth = 2.4;
          cx.setLineDash([8, 4]);
          for (const seg of osmBounds.citySegs) {
            if (seg.length < 2) continue;
            cx.beginPath();
            seg.forEach(([lat, lng], idx) => {
              const px = X(lng), py = Y(lat);
              idx === 0 ? cx.moveTo(px, py) : cx.lineTo(px, py);
            });
            cx.stroke();
          }
          cx.setLineDash([]);
        }

        // 3. 13 行政區名稱標籤
        if (showDistrictBorders && Array.isArray(osmBounds.districts) && V.z >= 900) {
          cx.font = 'bold 12px sans-serif';
          cx.textAlign = 'center';
          cx.textBaseline = 'middle';
          for (const d of osmBounds.districts) {
            if (!d.label) continue;
            const lx = X(d.label[1]), ly = Y(d.label[0]);
            if (lx < -60 || lx > cw + 60 || ly < -40 || ly > ch + 40) continue;
            const w = cx.measureText(d.name).width + 10;
            cx.fillStyle = srcCfg.labelBg || (isDark ? 'rgba(15, 23, 42, 0.78)' : 'rgba(255, 255, 255, 0.85)');
            cx.fillRect(lx - w / 2, ly - 9, w, 18);
            cx.fillStyle = srcCfg.labelText || (isDark ? '#e0f2fe' : '#312e81');
            cx.fillText(d.name, lx, ly + 0.5);
          }
        }

        cx.restore();
      }

      // 路名／地址搜尋定位（支援 "緯度,經度" 直接定位，或透過 Nominatim 查詢桃園路名/地址）
      async function searchLocationAndPin(rawQuery) {
        const q = String(rawQuery || '').trim();
        if (!q) return W.customAlert('請先輸入路名、路口或地址（例如：領航北路四段122號、春日路、中壢區中正路）', 'error');

        // 1. 若輸入本身為「緯度,經度」（例如 24.9936,121.3010）
        const coordMatch = q.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
        if (coordMatch) {
          const lat = parseFloat(coordMatch[1]);
          const lng = parseFloat(coordMatch[2]);
          if (isFinite(lat) && isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
            V.y = lat;
            V.x = lng;
            V.z = Math.max(V.z, 55000);
            searchPin = { lat, lng, label: `${lat.toFixed(6)}, ${lng.toFixed(6)}` };
            if (drawCtx && canEdit()) {
              pts = drawCtx.geomType === 'point' ? [[lat, lng]] : [...pts, [lat, lng]];
              renderBar();
            }
            dirty = 1;
            return;
          }
        }

        // 2. 透過 Nominatim 查詢桃園路名或地址
        const queryWithCity = /桃園|市|區|路|街|段|巷|弄|號/.test(q) ? (q.includes('桃園') ? q : `桃園市 ${q}`) : `桃園市 ${q}`;
        const statusEl = $('em-search-status');
        if (statusEl) {
          statusEl.classList.remove('hidden');
          statusEl.textContent = '搜尋中⋯';
        }

        try {
          const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&countrycodes=tw&accept-language=zh-TW&q=${encodeURIComponent(queryWithCity)}`;
          const res = await fetch(url);
          if (!res.ok) throw new Error('查詢服務暫時無法連線');
          const list = await res.json();
          if (!Array.isArray(list) || list.length === 0) {
            if (statusEl) { statusEl.textContent = ''; statusEl.classList.add('hidden'); }
            return W.customAlert(`找不到「${q}」的定位結果，請嘗試加上行政區或完整路名（例如：桃園市大園區領航北路四段122號）。`, 'error');
          }
          // 優先挑選落在桃園大致範圍（lat 24.6~25.15, lng 120.95~121.55）的結果
          const best = list.find(item => {
            const la = parseFloat(item.lat), lo = parseFloat(item.lon);
            return la >= 24.6 && la <= 25.15 && lo >= 120.95 && lo <= 121.55;
          }) || list[0];

          const lat = parseFloat(best.lat);
          const lng = parseFloat(best.lon);
          const shortName = (best.display_name || q).split(',').slice(0, 3).join(' ').trim();
          V.y = lat;
          V.x = lng;
          V.z = Math.max(V.z, 65000);
          searchPin = { lat, lng, label: shortName || q };
          if (drawCtx && canEdit()) {
            pts = drawCtx.geomType === 'point' ? [[lat, lng]] : [...pts, [lat, lng]];
          }
          renderBar();
          dirty = 1;
        } catch (err) {
          if (statusEl) { statusEl.textContent = ''; statusEl.classList.add('hidden'); }
          W.customAlert('地址定位查詢失敗：' + (err.message || '網路異常'), 'error');
        }
      }

      function style(id) {
        if (S[id]) return S[id];
        const its = items();
        const i = Math.max(0, its.findIndex(x => x.docId === id));
        const u = String(its[i]?.unit || '').trim();
        const line = /^(m|km|公尺|米|公里)$/i.test(u);
        return { type: line ? 'line' : 'point', color: PAL[i % PAL.length], size: line ? 4 : 6, shape: 'circle', dash: false };
      }
      function featType(f, fallbackItemId) {
        if (f && (f.geomType === 'point' || f.geomType === 'line')) return f.geomType;
        return style(f?.item || fallbackItemId).type;
      }

      const toG = a => a.map(p => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(';');
      const fromG = s => String(s || '').split(';').map(t => t.split(',').map(Number)).filter(p => p.length > 1 && isFinite(p[0]) && isFinite(p[1]));
      const G = f => f._g || (f._g = fromG(f.g));

      // 取得目前年度與分區篩選後的已完工派工單，確保地圖與「數量統計」100% 同步
      function getFilteredWos() {
        const yr = $('eval-stat-year')?.value || '';
        const dst = $('eval-stat-district')?.value || '';
        return W.getFilteredEvalWorkOrders ? W.getFilteredEvalWorkOrders(yr, dst) : [];
      }
      function getCategoryCaseStats(itemId) {
        const wos = getFilteredWos().filter(w => W.parseEvalPositiveNum(w.evalData?.[itemId]) > 0);
        const woIds = new Set(wos.map(w => w.docId));
        const linkedFeatsByWo = new Map();
        const manualFeats = [];
        F.forEach(f => {
          if (f.item !== itemId) return;
          if (f.wo) {
            if (woIds.has(f.wo) && !linkedFeatsByWo.has(f.wo)) linkedFeatsByWo.set(f.wo, f);
          } else {
            manualFeats.push(f);
          }
        });
        let plottedWo = 0;
        const woRows = wos.map(w => {
          const feat = linkedFeatsByWo.get(w.docId) || null;
          const hasGeo = Boolean(feat && G(feat).length > 0);
          if (hasGeo) plottedWo++;
          return { wo: w, feat, hasGeo, value: W.parseEvalPositiveNum(w.evalData?.[itemId]) };
        });
        const plottedManual = manualFeats.filter(f => G(f).length > 0).length;
        return {
          woRows,
          manualFeats,
          totalCases: woRows.length + manualFeats.length,
          plottedCount: plottedWo + plottedManual
        };
      }
      function getFeatureForWo(itemId, woDocId) {
        return F.find(f => f.item === itemId && f.wo === woDocId) || null;
      }
      function getVisibleFeatures() {
        const filteredWos = getFilteredWos();
        const filteredWoIds = new Set(filteredWos.map(w => w.docId));
        return F.filter(f => {
          if (!isLayerOn(f.item)) return false;
          if (!G(f).length) return false;
          if (f.wo && !filteredWoIds.has(f.wo)) return false;
          return true;
        });
      }

      // 介面建立（將分頁列置於過濾條件卡下方，讓過濾條件同時控制數量統計與成果地圖）
      let sec, tabBar, statPanel, wrap, cv, cx;
      function build() {
        sec = $('section-eval-stats');
        if (!sec || $('emap')) return;
        statPanel = $('eval-stat-panel');
        tabBar = document.createElement('div');
        tabBar.className = 'flex gap-2 mb-1';
        tabBar.innerHTML = `<button data-t="stat" class="tab-btn px-4 py-2 bg-indigo-600 text-white font-bold shadow-sm"><i class="fas fa-chart-bar mr-1"></i>數量統計</button><button data-t="map" class="tab-btn px-4 py-2 bg-slate-100 text-slate-600 hover:bg-slate-200"><i class="fas fa-map-location-dot mr-1"></i>改善成果地圖</button>`;
        if (statPanel) sec.insertBefore(tabBar, statPanel);
        else sec.insertBefore(tabBar, sec.firstChild);

        wrap = document.createElement('div');
        wrap.id = 'emap';
        wrap.className = 'hidden relative bg-white rounded-xl border border-slate-200 overflow-hidden';
        wrap.style.cssText = 'height:calc(100vh - 285px);min-height:480px';
        wrap.innerHTML = `<canvas id="emc" style="position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab"></canvas>
          <div id="em-bar" class="absolute top-3 left-3 right-3 flex flex-wrap gap-2 items-center pointer-events-none z-10"></div>
          <div id="em-layers" class="absolute top-14 right-3 w-72 max-w-[calc(100%-1.5rem)] max-h-[72%] overflow-auto bg-white/95 border border-slate-200 rounded-xl shadow-lg p-3 text-sm z-10"></div>
          <div id="em-info" class="hidden absolute bottom-10 left-3 w-80 max-w-[calc(100%-1.5rem)] bg-white/95 border border-slate-200 rounded-xl shadow-lg p-3 text-sm z-10"></div>
          <div id="em-coord" class="absolute bottom-2 left-3 bg-white/90 border border-slate-200 rounded-lg px-2.5 py-1 text-[11px] font-mono text-slate-500 shadow-sm pointer-events-none z-10">座標：移至地圖顯示</div>
          <div id="em-attr" class="absolute bottom-2 right-14 bg-white/85 border border-slate-200 rounded px-2 py-0.5 text-[10px] text-slate-500 pointer-events-none z-10">${esc(TILE_SOURCES[tileMode]?.attr || '© OpenStreetMap contributors')}</div>
          <div class="absolute bottom-3 right-3 flex flex-col bg-white/95 border border-slate-200 rounded-xl shadow overflow-hidden z-10"><button id="em-zi" class="w-9 h-9 text-lg hover:bg-slate-100" title="放大">＋</button><button id="em-zo" class="w-9 h-9 text-lg hover:bg-slate-100 border-t" title="縮小">－</button><button id="em-zf" class="w-9 h-9 text-xs hover:bg-slate-100 border-t" title="縮放至桃園全市">全市</button></div>`;
        sec.appendChild(wrap);
        cv = $('emc');
        cx = cv.getContext('2d');

        const m = document.createElement('div');
        m.id = 'em-modal';
        m.className = 'hidden fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-[130] flex items-center justify-center p-3';
        m.innerHTML = '<div id="em-mb" class="bg-white rounded-2xl shadow-2xl p-5 w-full max-w-lg max-h-[90vh] overflow-auto"></div>';
        document.body.appendChild(m);
        m.addEventListener('mousedown', e => { if (e.target === m) closeM(); });

        tabBar.querySelectorAll('button').forEach(b => (b.onclick = () => tab(b.dataset.t)));
        $('em-zi').onclick = () => zoomAt(cw / 2, ch / 2, 1.6);
        $('em-zo').onclick = () => zoomAt(cw / 2, ch / 2, 0.62);
        $('em-zf').onclick = fit;

        new ResizeObserver(resize).observe(wrap);
        bindPointer();
        if (innerWidth < 768) $('em-layers').classList.add('hidden');
        renderBar();
        renderLayers();
        requestAnimationFrame(loop);
      }

      function tab(t) {
        const isMap = t === 'map';
        if (statPanel) statPanel.classList.toggle('hidden', isMap);
        wrap.classList.toggle('hidden', !isMap);
        tabBar.querySelectorAll('button').forEach(b => {
          const a = b.dataset.t === t;
          b.className = 'tab-btn px-4 py-2 ' + (a ? 'bg-indigo-600 text-white font-bold shadow-sm' : 'bg-slate-100 text-slate-600 hover:bg-slate-200');
        });
        if (isMap) {
          init();
          loadOsmBoundaries(false);
          resize();
          renderBar();
          renderLayers();
          showInfo();
          if (!fitted) fit();
          dirty = 1;
        }
      }

      function afterOpenEval() {
        build();
        init();
        decorate();
        renderBar();
        renderLayers();
        dirty = 1;
      }
      const openM = h => { $('em-mb').innerHTML = h; $('em-modal').classList.remove('hidden'); };
      const closeM = () => $('em-modal').classList.add('hidden');
      W.__emClose = closeM;

      function init() {
        if (inited) return;
        inited = true;
        loadOsmBoundaries(false);
        sub('mapFeatures', a => {
          F = a;
          F.forEach(f => (f._g = null));
          if (sel) sel = F.find(f => f.id === sel.id) || null;
          refresh();
        });
        sub('mapStyles', a => {
          S = {};
          a.forEach(s => (S[s.id] = s));
          refresh();
        });
        sub('mapRoads', a => {
          R = [];
          a.sort((x, y) => (x.id < y.id ? -1 : 1)).forEach(r => {
            try {
              const arr = JSON.parse(r.s);
              arr.forEach(item => Array.isArray(item) ? addRoad(item, 2) : addRoad(item.p, item.l || 2));
            } catch (e) {}
          });
          if (R.length && !fitted) fit();
          dirty = 1;
        });
      }

      function refreshDetailModalIfOpen() {
        const dm = $('eval-detail-modal');
        if (dm && !dm.classList.contains('hidden') && W.currentEvalDetailParams) {
          const { itemId, yr, dst } = W.currentEvalDetailParams;
          W.openEvalDetail(itemId, yr, dst);
        }
      }

      function refresh() {
        renderBar();
        renderLayers();
        showInfo();
        decorate();
        refreshDetailModalIfOpen();
        dirty = 1;
      }

      // 與「數量統計」卡片整合：顯示類別樣式色點與地圖標註進度捷徑
      function decorate() {
        const box = $('eval-dashboard-results');
        if (!box) return;
        box.querySelectorAll('[onclick^="window.openEvalDetail"]').forEach(card => {
          const id = (card.getAttribute('onclick').match(/'([^']+)'/) || [])[1];
          if (!id) return;
          const st = getCategoryCaseStats(id);
          const s = style(id);
          let a = card.querySelector('.em-link');
          if (!a) {
            a = document.createElement('div');
            a.className = 'em-link text-[11px] font-bold mt-1.5 pt-1.5 border-t border-slate-100 flex items-center justify-center gap-1.5 text-sky-600 hover:text-indigo-700';
            a.onclick = e => { e.stopPropagation(); focusCategoryOnMap(id); };
            card.appendChild(a);
          }
          a.innerHTML = `<span style="width:9px;height:9px;border-radius:${s.type==='line'?'2px':'99px'};background:${s.color};display:inline-block"></span><span>地圖 ${st.plottedCount}/${st.totalCases} 筆</span>`;
        });
      }

      function focusCategoryOnMap(itemId) {
        init();
        on[itemId] = true;
        expanded[itemId] = true;
        tab('map');
        renderLayers();
        $('em-layers')?.classList.remove('hidden');
        dirty = 1;
      }

      function focusFeature(feat) {
        if (!feat) return;
        const g = G(feat);
        on[feat.item] = true;
        sel = feat;
        tab('map');
        if (g.length) {
          let la0 = 1e9, la1 = -1e9, lo0 = 1e9, lo1 = -1e9;
          g.forEach(p => { la0 = Math.min(la0, p[0]); la1 = Math.max(la1, p[0]); lo0 = Math.min(lo0, p[1]); lo1 = Math.max(lo1, p[1]); });
          V.y = (la0 + la1) / 2;
          V.x = (lo0 + lo1) / 2;
          if (g.length > 1 && cw) {
            const spanX = Math.max(0.002, (lo1 - lo0) * K);
            const spanY = Math.max(0.002, la1 - la0);
            V.z = Math.min(120000, Math.max(15000, Math.min(cw / spanX, ch / spanY) * 0.45));
          } else {
            V.z = Math.max(V.z, 35000);
          }
        }
        showInfo();
        renderLayers();
        dirty = 1;
      }

      function focusWoOnMap(itemId, woDocId) {
        init();
        $('eval-detail-modal')?.classList.add('hidden');
        const feat = getFeatureForWo(itemId, woDocId);
        if (feat && G(feat).length) {
          focusFeature(feat);
        } else {
          startWoMapPick(itemId, woDocId);
        }
      }

      // 啟動互動式地圖點選 / 路段繪製（支援派工單案件、既有圖徵重繪、或新增獨立位置）
      function startInteractiveDraw({ itemId, woDocId = '', feat = null, geomType = null }) {
        init();
        const resolvedFeat = feat || (woDocId ? getFeatureForWo(itemId, woDocId) : null);
        const wo = woDocId ? (W.workOrders || []).find(w => w.docId === woDocId) : (resolvedFeat?.wo ? (W.workOrders || []).find(w => w.docId === resolvedFeat.wo) : null);
        const gType = geomType || (resolvedFeat ? featType(resolvedFeat, itemId) : style(itemId).type);
        const existingPts = resolvedFeat ? G(resolvedFeat).map(p => [...p]) : [];
        on[itemId] = true;
        drawCtx = {
          itemId,
          woDocId: wo?.docId || resolvedFeat?.wo || '',
          featId: resolvedFeat?.id || '',
          existingFeat: resolvedFeat || null,
          wo: wo || null,
          geomType: gType,
          label: resolvedFeat?.name || (wo ? `${wo.id || '尚未編號'} ${wo.location || ''}`.trim() : (items().find(i => i.docId === itemId)?.name || '新位置'))
        };
        pts = gType === 'point' ? (existingPts.length ? [existingPts[0]] : []) : existingPts;
        sel = null;
        tab('map');
        if (existingPts.length) {
          V.y = existingPts[0][0];
          V.x = existingPts[0][1];
          V.z = Math.max(V.z, 25000);
        }
        cv && (cv.style.cursor = 'crosshair');
        showInfo();
        renderBar();
        renderLayers();
        dirty = 1;
      }

      function startWoMapPick(itemId, woDocId) {
        $('eval-detail-modal')?.classList.add('hidden');
        startInteractiveDraw({ itemId, woDocId });
      }

      function cancelDraw() {
        drawCtx = null;
        pts = [];
        cv && (cv.style.cursor = 'grab');
        renderBar();
        dirty = 1;
      }

      async function saveInteractiveDraw(openDetailAfter = false) {
        if (!drawCtx) return;
        if (drawCtx.geomType === 'line' && pts.length < 2) {
          return W.customAlert('路段線段請至少在地圖上點選 2 個點！', 'error');
        }
        if (drawCtx.geomType === 'point' && pts.length < 1) {
          return W.customAlert('請先在地圖上點選 1 個位置！', 'error');
        }
        const finalPts = drawCtx.geomType === 'point' ? [pts[0]] : pts;
        const gStr = toG(finalPts);
        const ex = drawCtx.existingFeat;
        const wo = drawCtx.wo;
        const draft = {
          id: ex?.id || '',
          item: drawCtx.itemId,
          name: ex?.name || wo?.location || '',
          date: ex?.date || wo?.actualDate || '',
          desc: ex?.desc || wo?.content || '',
          wo: drawCtx.woDocId || '',
          geomType: drawCtx.geomType,
          g: gStr
        };

        // 若是全新無綁定派工單的獨立位置，或使用者點「編輯詳細資料」，先開啟對話框確認名稱與說明
        if (openDetailAfter || (!ex && !wo)) {
          featDlg(draft, !ex, true);
          return;
        }
        const saveId = draft.id || uid();
        const ok = await put('mapFeatures', saveId, {
          item: draft.item,
          name: draft.name,
          date: draft.date,
          desc: draft.desc,
          wo: draft.wo,
          geomType: draft.geomType,
          g: draft.g,
          by: W.currentUser?.username || '',
          at: Date.now()
        });
        if (ok) {
          cancelDraw();
          sel = F.find(f => f.id === saveId) || null;
          showInfo();
          dirty = 1;
        }
      }

      // 圖層面板（顯示各類別樣式編輯、已標/總筆數，並可展開列出所有關聯派工單直接操作）
      function swatch(s) {
        return s.type === 'line'
          ? `<svg width="24" height="14"><line x1="2" y1="7" x2="22" y2="7" stroke="${s.color}" stroke-width="${Math.min(6, s.size)}" ${s.dash ? 'stroke-dasharray="5 3"' : ''} stroke-linecap="round"/></svg>`
          : `<svg width="24" height="14"><circle cx="12" cy="7" r="5" fill="${s.color}"/></svg>`;
      }

      function renderLayers() {
        const el = $('em-layers');
        if (!el) return;
        const its = items();
        if (!its.length) {
          el.innerHTML = '<div class="text-slate-400 text-xs">尚無考評項目。請先到「系統設定 → 道路考評項目管理」建立。</div>';
          return;
        }
        const groups = {};
        (W.evalCategories || []).forEach(c => (groups[c.name] = []));
        groups['未分類'] = [];
        its.forEach(i => (groups[i.category] || groups['未分類']).push(i));

        el.innerHTML = `<div class="flex justify-between items-center mb-2 pb-1.5 border-b border-slate-100"><b class="text-slate-700">改善類別圖層</b><span class="flex gap-1"><button class="em-b text-xs" data-all="1">全開</button><button class="em-b text-xs" data-all="0">全關</button></span></div>` +
          Object.entries(groups).filter(([, v]) => v.length).map(([k, v]) =>
            `<div class="mt-2"><div class="text-[11px] font-bold text-indigo-700 bg-indigo-50 inline-block px-2 py-0.5 rounded mb-1">${esc(k)}</div>` +
            v.map(i => {
              const s = style(i.docId);
              const st = getCategoryCaseStats(i.docId);
              const layerActive = isLayerOn(i.docId);
              const isExp = Boolean(expanded[i.docId]);
              const badgeCls = st.totalCases === 0
                ? 'bg-slate-100 text-slate-400'
                : (st.plottedCount === st.totalCases ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800');

              let casesHtml = '';
              if (isExp) {
                const woListHtml = st.woRows.map(row => {
                  const title = `${row.wo.id || '尚未編號'} ${row.wo.location || ''}`.trim();
                  return `<div class="flex items-center justify-between gap-1 py-1 px-1.5 rounded hover:bg-slate-50 border-b border-slate-100 last:border-0 text-[11px]">
                    <div class="truncate flex-1" title="${esc(title)} (${row.value}${esc(i.unit || '')})">
                      <span class="inline-block w-2 h-2 rounded-full mr-1 ${row.hasGeo ? 'bg-emerald-500' : 'bg-amber-400'}"></span>
                      <span class="font-semibold text-slate-700">${esc(row.wo.id || '尚未編號')}</span>
                      <span class="text-slate-500 ml-1">${esc(row.wo.location || '')}</span>
                    </div>
                    <div class="flex-none flex items-center gap-1">
                      ${row.hasGeo
                        ? `<button type="button" class="px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 hover:bg-sky-100 font-bold" data-focus-wo="${i.docId}|${row.wo.docId}" title="定位">定位</button>` +
                          `<button type="button" class="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 hover:bg-amber-100 font-bold" data-pick-wo="${i.docId}|${row.wo.docId}" title="在地圖重設點或路段">重繪</button>`
                        : `<button type="button" class="px-1.5 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 font-bold" data-pick-wo="${i.docId}|${row.wo.docId}" title="前往地圖標註">標註</button>`}
                      <button type="button" class="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-bold" data-edit-wo="${i.docId}|${row.wo.docId}" title="編輯地圖資訊">編輯</button>
                    </div>
                  </div>`;
                }).join('');

                const manualHtml = st.manualFeats.map(f => {
                  return `<div class="flex items-center justify-between gap-1 py-1 px-1.5 rounded hover:bg-slate-50 border-b border-slate-100 last:border-0 text-[11px]">
                    <div class="truncate flex-1" title="${esc(f.name || '獨立標註')}">
                      <span class="inline-block w-2 h-2 rounded-full mr-1 bg-indigo-500"></span>
                      <span class="font-semibold text-slate-700">${esc(f.name || '（獨立標註）')}</span>
                    </div>
                    <div class="flex-none flex items-center gap-1">
                      <button type="button" class="px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 hover:bg-sky-100 font-bold" data-focus-f="${f.id}">定位</button>
                      <button type="button" class="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100 font-bold" data-edit-f="${f.id}">編輯</button>
                    </div>
                  </div>`;
                }).join('');

                casesHtml = `<div class="ml-3 pl-2 border-l-2 border-indigo-100 my-1 space-y-0.5 bg-slate-50/60 rounded-r py-1">${woListHtml}${manualHtml || (!woListHtml ? '<div class="text-[11px] text-slate-400 px-1.5 py-1">目前無已完工案件</div>' : '')}</div>`;
              }

              return `<div class="border-b border-slate-100 last:border-0 py-1">
                <div class="flex items-center gap-1.5 select-none">
                  <button type="button" class="w-4 h-5 flex-none text-slate-400 hover:text-indigo-600 text-xs" data-exp="${i.docId}" title="展開/收合案件列表"><i class="fas fa-chevron-${isExp ? 'down' : 'right'}"></i></button>
                  <div class="flex items-center gap-1.5 flex-1 min-w-0 cursor-pointer ${layerActive ? '' : 'opacity-40'}" data-l="${i.docId}" title="點擊顯示/隱藏圖層">
                    <span class="w-6 flex-none">${swatch(s)}</span>
                    <span class="flex-1 truncate font-medium text-slate-700" title="${esc(i.name)}">${esc(i.name)}</span>
                  </div>
                  <button type="button" class="px-1.5 py-0.5 rounded-full text-[11px] font-bold flex-none ${badgeCls}" data-exp="${i.docId}" title="已標註 / 總案件數（點擊展開案件）">${st.plottedCount}/${st.totalCases}</button>
                  ${canEdit() ? `<button type="button" class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-indigo-100 text-slate-600 hover:text-indigo-700 text-[11px] font-bold flex-none" data-s="${i.docId}" title="編輯顏色、點/線型態"><i class="fas fa-palette"></i></button>` : ''}
                </div>
                ${casesHtml}
              </div>`;
            }).join('') + '</div>'
          ).join('');

        el.querySelectorAll('[data-l]').forEach(r => (r.onclick = () => {
          on[r.dataset.l] = !isLayerOn(r.dataset.l);
          renderLayers();
          dirty = 1;
        }));
        el.querySelectorAll('[data-exp]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          expanded[b.dataset.exp] = !expanded[b.dataset.exp];
          renderLayers();
        }));
        el.querySelectorAll('[data-s]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          styleDlg(b.dataset.s);
        }));
        el.querySelectorAll('[data-all]').forEach(b => (b.onclick = () => {
          items().forEach(i => (on[i.docId] = b.dataset.all === '1'));
          renderLayers();
          dirty = 1;
        }));
        el.querySelectorAll('[data-focus-wo]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          const [itemId, woDocId] = b.dataset.focusWo.split('|');
          const f = getFeatureForWo(itemId, woDocId);
          if (f) focusFeature(f);
        }));
        el.querySelectorAll('[data-pick-wo]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          const [itemId, woDocId] = b.dataset.pickWo.split('|');
          startInteractiveDraw({ itemId, woDocId });
        }));
        el.querySelectorAll('[data-edit-wo]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          const [itemId, woDocId] = b.dataset.editWo.split('|');
          openWoMapEditor(itemId, woDocId);
        }));
        el.querySelectorAll('[data-focus-f]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          const f = F.find(x => x.id === b.dataset.focusF);
          if (f) focusFeature(f);
        }));
        el.querySelectorAll('[data-edit-f]').forEach(b => (b.onclick = e => {
          e.stopPropagation();
          const f = F.find(x => x.id === b.dataset.editF);
          if (f) featDlg(f, false);
        }));
      }

      function renderBar() {
        const b = $('em-bar');
        if (!b) return;
        const ed = canEdit(), its = items();
        const rs = getRoadStyle();
        const tileOpts = Object.entries(TILE_SOURCES).map(([k, v]) => `<option value="${k}" ${tileMode === k ? 'selected' : ''}>🗺️ ${v.name}</option>`).join('');
        const prevSearchVal = $('em-addr-input')?.value || '';
        let h = `<button class="em-b pointer-events-auto shadow-sm" id="em-tg"><i class="fas fa-layer-group mr-1 text-indigo-600"></i>圖層與案件</button>` +
          `<select id="em-tile" class="pointer-events-auto border border-slate-300 rounded-lg px-2.5 py-1 text-sm bg-white shadow-sm font-semibold text-slate-700" title="切換地圖底圖">${tileOpts}</select>` +
          `<button type="button" id="em-dist-tg" class="em-b pointer-events-auto shadow-sm font-semibold ${showDistrictBorders ? 'text-indigo-700 border-indigo-300 bg-indigo-50/70' : ''}" title="顯示或隱藏 OpenStreetMap 實際 13 區界線與區名"><i class="fas fa-draw-polygon mr-1"></i>13區界線</button>` +
          `<button type="button" id="em-road-st" class="em-b pointer-events-auto shadow-sm font-semibold ${rs.visible ? '' : 'opacity-60'}" title="調整已匯入道路底圖的顏色、透明度、粗細與顯示開關"><i class="fas fa-road mr-1" style="color:${rs.useCustomColor ? esc(rs.color) : '#475569'}"></i>道路樣式</button>` +
          `<div class="pointer-events-auto inline-flex items-center bg-white border border-slate-300 rounded-lg shadow-sm overflow-hidden">` +
            `<input id="em-addr-input" type="text" value="${esc(prevSearchVal)}" placeholder="輸入路名、路口或地址定位..." class="px-2.5 py-1 text-sm text-slate-700 outline-none w-48 sm:w-56">` +
            `<button type="button" id="em-addr-go" class="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold" title="搜尋並定位到該位置"><i class="fas fa-search mr-1"></i>定位</button>` +
            (searchPin ? `<button type="button" id="em-addr-clr" class="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-bold border-l" title="清除定位圖釘"><i class="fas fa-times"></i></button>` : '') +
          `</div>` +
          `<span id="em-search-status" class="pointer-events-auto text-xs font-semibold text-indigo-700 bg-white/90 px-2 py-0.5 rounded shadow-sm ${searchPin ? '' : 'hidden'}">${searchPin ? '已定位：' + esc(searchPin.label) : ''}</span>`;
        if (ed) {
          if (drawCtx) {
            const isLine = drawCtx.geomType === 'line';
            const hint = isLine
              ? `繪製路段「${esc(drawCtx.label)}」（已點 ${pts.length} 點，點擊新增 / 拖曳紅框節點微調）`
              : `標註點位「${esc(drawCtx.label)}」（${pts.length ? '已定位，可拖曳或重選' : '請點擊地圖放置位置'}）`;
            h += `<span class="pointer-events-auto bg-indigo-50 border border-indigo-300 text-indigo-900 font-bold rounded-lg px-3 py-1 text-xs shadow-sm">${hint}</span>` +
              `<button class="em-b pointer-events-auto shadow-sm" id="em-sw" title="切換點位或路段線段"><i class="fas fa-exchange-alt mr-1"></i>改為${isLine ? '點位' : '路段線'}</button>` +
              (isLine ? `<button class="em-b pointer-events-auto shadow-sm" id="em-un">復原一點</button><button class="em-b pointer-events-auto shadow-sm" id="em-cl">清空重畫</button>` : '') +
              `<button class="em-b em-ok pointer-events-auto shadow-sm" id="em-fin"><i class="fas fa-check mr-1"></i>確認儲存</button>` +
              `<button class="em-b pointer-events-auto shadow-sm" id="em-dt">詳細資料</button>` +
              `<button class="em-b pointer-events-auto shadow-sm" id="em-cx">取消</button>`;
          } else {
            h += `<select id="em-add" class="pointer-events-auto border border-slate-300 rounded-lg px-2.5 py-1 text-sm bg-white shadow-sm"><option value="">＋ 地圖新增位置（選擇考評類別）</option>${its.map(i => `<option value="${i.docId}">${esc(i.name)}（${style(i.docId).type === 'line' ? '線' : '點'}）</option>`).join('')}</select><button class="em-b pointer-events-auto shadow-sm" id="em-io"><i class="fas fa-file-arrow-up mr-1"></i>匯入／匯出</button>${cloud() ? `<button class="em-b pointer-events-auto shadow-sm" id="em-sync" title="手動向雲端同步最新地圖資料（節省日常讀取額度）"><i class="fas fa-cloud-arrow-down mr-1 text-sky-600"></i>同步雲端</button>` : ''}`;
          }
        } else {
          h += `<button class="em-b pointer-events-auto shadow-sm" id="em-io"><i class="fas fa-file-arrow-down mr-1"></i>匯出</button>`;
        }
        b.innerHTML = h;
        $('em-tg').onclick = () => $('em-layers').classList.toggle('hidden');
        $('em-tile') && ($('em-tile').onchange = e => {
          tileMode = e.target.value;
          try { localStorage.setItem('tyDispatchTileMode', tileMode); } catch (err) {}
          const attrEl = $('em-attr');
          if (attrEl) attrEl.textContent = TILE_SOURCES[tileMode]?.attr || '© OpenStreetMap contributors';
          dirty = 1;
        });
        $('em-dist-tg') && ($('em-dist-tg').onclick = () => {
          showDistrictBorders = !showDistrictBorders;
          try { localStorage.setItem('tyDispatchShowDistBorders', showDistrictBorders ? '1' : '0'); } catch (err) {}
          if (showDistrictBorders && !osmBounds) loadOsmBoundaries(false);
          renderBar();
          dirty = 1;
        });
        $('em-road-st') && ($('em-road-st').onclick = roadStyleDlg);
        const runAddrSearch = () => searchLocationAndPin($('em-addr-input')?.value || '');
        $('em-addr-go') && ($('em-addr-go').onclick = runAddrSearch);
        $('em-addr-input') && ($('em-addr-input').onkeydown = e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            runAddrSearch();
          }
        });
        $('em-addr-clr') && ($('em-addr-clr').onclick = () => {
          searchPin = null;
          if ($('em-addr-input')) $('em-addr-input').value = '';
          renderBar();
          dirty = 1;
        });
        $('em-add') && ($('em-add').onchange = e => {
          if (!e.target.value) return;
          const itemId = e.target.value;
          e.target.value = '';
          startInteractiveDraw({ itemId });
        });
        $('em-sw') && ($('em-sw').onclick = () => {
          if (!drawCtx) return;
          drawCtx.geomType = drawCtx.geomType === 'line' ? 'point' : 'line';
          if (drawCtx.geomType === 'point' && pts.length > 1) pts = [pts[0]];
          renderBar();
          dirty = 1;
        });
        $('em-cx') && ($('em-cx').onclick = cancelDraw);
        $('em-un') && ($('em-un').onclick = () => { pts.pop(); renderBar(); dirty = 1; });
        $('em-cl') && ($('em-cl').onclick = () => { pts = []; renderBar(); dirty = 1; });
        $('em-fin') && ($('em-fin').onclick = () => saveInteractiveDraw(false));
        $('em-dt') && ($('em-dt').onclick = () => saveInteractiveDraw(true));
        $('em-io') && ($('em-io').onclick = ioDlg);
        $('em-sync') && ($('em-sync').onclick = async () => {
          const btn = $('em-sync');
          if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>同步中⋯'; }
          await Promise.all([
            fetchColOnce('mapFeatures', true),
            fetchColOnce('mapStyles', true),
            fetchColOnce('mapRoads', true),
            fetchColOnce('mapBoundaries', true)
          ]);
          if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-cloud-arrow-down mr-1 text-sky-600"></i>同步雲端'; }
          W.customAlert?.('已同步最新雲端地圖資料！', 'info');
        });
      }

      function showInfo() {
        const b = $('em-info');
        if (!b) return;
        if (!sel) { b.classList.add('hidden'); return; }
        const it = items().find(i => i.docId === sel.item);
        const wo = sel.wo ? (W.workOrders || []).find(w => w.docId === sel.wo) : null;
        const gType = featType(sel);
        const evalVal = (wo && it) ? W.parseEvalPositiveNum(wo.evalData?.[it.docId]) : 0;
        b.classList.remove('hidden');
        b.innerHTML = `<div class="flex justify-between items-start gap-2"><div><div class="font-bold text-slate-800">${esc(sel.name || wo?.location || '（未命名）')}</div><div class="text-xs text-indigo-600 font-semibold">${esc(it?.name || '')}${evalVal ? ` · ${evalVal} ${esc(it?.unit || '')}` : ''}${sel.date ? ' · ' + esc(sel.date) : ''} · <span class="text-slate-500">${gType === 'line' ? '路段線' : '點位'}</span></div></div><button class="text-slate-400 hover:text-rose-500" id="em-xi"><i class="fas fa-times"></i></button></div>` +
          `${sel.desc ? `<div class="mt-2 text-slate-600 whitespace-pre-wrap text-xs">${esc(sel.desc)}</div>` : ''}` +
          `<div class="mt-2.5 flex flex-wrap gap-1.5 items-center justify-end">` +
          `${wo ? `<button class="em-b text-xs" id="em-wo"><i class="fas fa-file-alt mr-1 text-indigo-500"></i>派工單 ${esc(wo.id || '尚未編號')}</button>` : ''}` +
          `${canEdit() ? `<button class="em-b text-xs" style="color:#b45309;border-color:#fcd34d;background:#fffbeb" id="em-mv"><i class="fas fa-draw-polygon mr-1"></i>調整位置/路段</button><button class="em-b em-p text-xs" id="em-ed"><i class="fas fa-pen mr-1"></i>編輯資料</button>` : ''}` +
          `</div>`;
        $('em-xi').onclick = () => { sel = null; showInfo(); dirty = 1; };
        $('em-wo') && ($('em-wo').onclick = () => W.openWoModal?.(wo.docId, true));
        $('em-mv') && ($('em-mv').onclick = () => startInteractiveDraw({ itemId: sel.item, woDocId: sel.wo || '', feat: sel }));
        $('em-ed') && ($('em-ed').onclick = () => featDlg(sel, false));
      }

      // 開啟指定派工單的地圖編輯視窗（供明細列表與圖層清單呼叫）
      function openWoMapEditor(itemId, woDocId) {
        init();
        const existing = getFeatureForWo(itemId, woDocId);
        if (existing) {
          featDlg(existing, false);
          return;
        }
        const wo = (W.workOrders || []).find(w => w.docId === woDocId);
        featDlg({
          item: itemId,
          wo: woDocId,
          name: wo?.location || '',
          date: wo?.actualDate || '',
          desc: wo?.content || '',
          geomType: '',
          g: ''
        }, true);
      }

      // 對話框（新增/編輯案件地圖資訊、類別樣式設定、匯入/匯出）
      function featDlg(f, isNew, fromDraw = false) {
        const its = items();
        const wos = [...(W.workOrders || [])].sort((a, b) => String(a.id || '').localeCompare(String(b.id || '')));
        const curGeomType = f.geomType || '';
        const catDefaultType = style(f.item || its[0]?.docId).type;
        openM(`<h2 class="text-lg font-bold mb-2">${isNew ? '新增' : '編輯'}改善成果地圖資訊</h2>
          <div class="grid grid-cols-2 gap-2">
            <div><label>改善類別（考評項目）</label><select id="f-i">${its.map(i => `<option value="${i.docId}" ${i.docId === f.item ? 'selected' : ''}>${esc(i.name)}</option>`).join('')}</select></div>
            <div><label>此案件顯示型態</label><select id="f-gt"><option value="" ${!curGeomType ? 'selected' : ''}>跟隨類別預設（${catDefaultType === 'line' ? '路段線' : '點位'}）</option><option value="point" ${curGeomType === 'point' ? 'selected' : ''}>點位（單點）</option><option value="line" ${curGeomType === 'line' ? 'selected' : ''}>路段線段（多點連線）</option></select></div>
          </div>
          <label>名稱（路口／路段）</label><input id="f-n" value="${esc(f.name)}" placeholder="例：中正路與復興路口">
          <div class="grid grid-cols-2 gap-2"><div><label>改善日期</label><input id="f-d" value="${esc(f.date)}" placeholder="例：2026-06-15"></div><div><label>連結派工單（選填）</label><select id="f-w"><option value="">不連結</option>${wos.map(w => `<option value="${w.docId}" ${w.docId === f.wo ? 'selected' : ''}>${esc(w.id || '尚未編號')}　${esc((w.location || '').slice(0, 14))}</option>`).join('')}</select></div></div>
          <label>說明</label><textarea id="f-x" rows="2">${esc(f.desc)}</textarea>
          <div class="flex items-center justify-between mt-2"><label style="margin:0">座標（緯度,經度；路段線以分號 ; 分隔多點）</label><button type="button" id="f-pick" class="text-xs bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 px-2 py-0.5 rounded font-bold"><i class="fas fa-map-marker-alt mr-1"></i>前往地圖點選/繪製</button></div>
          <textarea id="f-g" rows="2" class="mt-1 font-mono text-xs" placeholder="點位例：24.993600,121.301000&#10;線段例：24.9936,121.3010;24.9950,121.3035">${esc(f.g)}</textarea>
          <div class="flex gap-2 justify-end mt-4">${isNew ? '' : '<button class="em-b" style="color:#e11d48;border-color:#e11d48" id="f-del">刪除標註</button><span class="flex-1"></span>'}<button class="em-b" id="f-cx">取消</button><button class="em-b em-p" id="f-ok">儲存</button></div>`);

        $('f-cx').onclick = () => { closeM(); if (fromDraw) cancelDraw(); };
        $('f-pick').onclick = () => {
          const itemId = $('f-i').value;
          const gt = $('f-gt').value || style(itemId).type;
          const tempFeat = {
            ...(f || {}),
            item: itemId,
            name: $('f-n').value.trim(),
            date: $('f-d').value.trim(),
            desc: $('f-x').value,
            wo: $('f-w').value,
            geomType: $('f-gt').value,
            g: $('f-g').value.trim()
          };
          tempFeat._g = null;
          closeM();
          $('eval-detail-modal')?.classList.add('hidden');
          startInteractiveDraw({ itemId, woDocId: tempFeat.wo, feat: tempFeat, geomType: gt });
        };
        if (!isNew) {
          $('f-del').onclick = () => W.customConfirm('確定刪除此案件的地圖標註？', async () => {
            await del('mapFeatures', f.id);
            sel = null;
            closeM();
            showInfo();
          });
        }
        $('f-ok').onclick = async () => {
          const g = fromG($('f-g').value);
          if (!g.length) return W.customAlert('請輸入正確座標格式（例如 24.9936,121.3010），或點擊「前往地圖點選/繪製」', 'error');
          const iid = $('f-i').value;
          const gt = $('f-gt').value;
          const effType = (gt === 'point' || gt === 'line') ? gt : style(iid).type;
          if (effType === 'point') g.length = 1;
          else if (g.length < 2) return W.customAlert('路段線段需要至少 2 組座標（以分號 ; 分隔），或改選「點位」', 'error');
          const saveId = f.id || uid();
          const ok = await put('mapFeatures', saveId, {
            item: iid,
            name: $('f-n').value.trim(),
            date: $('f-d').value.trim(),
            desc: $('f-x').value,
            wo: $('f-w').value,
            geomType: gt,
            g: toG(g),
            by: W.currentUser?.username || '',
            at: Date.now()
          });
          if (ok) {
            closeM();
            if (fromDraw) cancelDraw();
            sel = F.find(x => x.id === saveId) || null;
            showInfo();
          }
        };
      }

      function styleDlg(id) {
        const it = items().find(i => i.docId === id), s = style(id);
        openM(`<h2 class="text-lg font-bold mb-1">類別地圖樣式設定：${esc(it?.name || '')}</h2><div class="text-xs text-slate-500 mb-2">調整此考評類別在地圖上的顏色、點位或路段線段顯示樣式。</div>
          <div class="grid grid-cols-2 gap-3">
            <div><label>位置型態</label><select id="s-t"><option value="point" ${s.type === 'point' ? 'selected' : ''}>點位（路口／設施點）</option><option value="line" ${s.type === 'line' ? 'selected' : ''}>線段（改善路段）</option></select></div>
            <div><label>圖示／線條顏色</label><div class="flex items-center gap-2"><input id="s-c" type="color" value="${s.color}"><div class="flex flex-wrap gap-1">${PAL.slice(0, 6).map(c => `<button type="button" class="w-5 h-5 rounded-full border border-slate-300" style="background:${c}" data-pal="${c}"></button>`).join('')}</div></div></div>
            <div><label>大小（點半徑／線寬）</label><input id="s-z" type="number" min="2" max="20" value="${s.size}"></div>
            <div><label>細部樣式</label><select id="s-h"></select></div>
          </div>
          <div class="text-xs text-amber-600 mt-3 bg-amber-50 p-2 rounded-lg border border-amber-200">提示：切換為「線段」後，原本僅有 1 點的案件仍會以虛線圓圈顯示，點選後按「調整位置/路段」即可補繪成完整路段。</div>
          <div class="flex gap-2 justify-end mt-4"><button class="em-b" id="s-rs">還原預設</button><span class="flex-1"></span><button class="em-b" id="s-cx">取消</button><button class="em-b em-p" id="s-ok">儲存樣式</button></div>`);
        const fill = () => {
          const l = $('s-t').value === 'line';
          $('s-h').innerHTML = l
            ? `<option value="0" ${!s.dash ? 'selected' : ''}>實線</option><option value="1" ${s.dash ? 'selected' : ''}>虛線</option>`
            : ['circle:圓形', 'square:方形', 'diamond:菱形', 'triangle:三角形'].map(x => {
                const [v, t] = x.split(':');
                return `<option value="${v}" ${s.shape === v ? 'selected' : ''}>${t}</option>`;
              }).join('');
        };
        fill();
        $('s-t').onchange = fill;
        $('em-mb').querySelectorAll('[data-pal]').forEach(btn => (btn.onclick = () => { $('s-c').value = btn.dataset.pal; }));
        $('s-cx').onclick = closeM;
        $('s-rs').onclick = async () => { await del('mapStyles', id); closeM(); };
        $('s-ok').onclick = async () => {
          const l = $('s-t').value === 'line', h = $('s-h').value;
          await put('mapStyles', id, { type: l ? 'line' : 'point', color: $('s-c').value, size: +$('s-z').value || 6, shape: l ? 'circle' : h, dash: l && h === '1' });
          closeM();
        };
      }

      // 匯入道路底圖樣式設定視窗（自訂顏色、透明度、粗細與顯示開關）
      function roadStyleDlg() {
        const rs = getRoadStyle();
        const roadPal = ['#475569', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#a855f7', '#ec4899', '#f8fafc'];
        openM(`<h2 class="text-lg font-bold mb-1">匯入道路底圖樣式設定</h2>
          <div class="text-xs text-slate-500 mb-3">調整已匯入 GeoJSON 道路線條的顏色、透明度與粗細（目前載入 ${R.length} 條道路）。</div>
          <label class="flex items-center gap-2 cursor-pointer" style="display:flex;margin:6px 0 10px">
            <input id="rs-vis" type="checkbox" ${rs.visible ? 'checked' : ''} style="width:16px;height:16px">
            <span class="text-sm font-bold text-slate-700">在地圖上顯示已匯入的道路線</span>
          </label>
          <div class="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-3">
            <label class="flex items-center gap-2 cursor-pointer" style="display:flex;margin:0">
              <input id="rs-cus" type="checkbox" ${rs.useCustomColor ? 'checked' : ''} style="width:16px;height:16px">
              <span class="text-sm font-semibold text-slate-700">使用自訂道路顏色（取消勾選則自動配合亮／暗底圖）</span>
            </label>
            <div id="rs-color-box" class="${rs.useCustomColor ? '' : 'opacity-45 pointer-events-none'}">
              <div class="flex items-center gap-2 mt-1">
                <input id="rs-c" type="color" value="${esc(rs.color)}">
                <div class="flex flex-wrap gap-1.5">${roadPal.map(c => `<button type="button" class="w-6 h-6 rounded-full border border-slate-300 shadow-sm" style="background:${c}" data-rpal="${c}" title="${c}"></button>`).join('')}</div>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-3 pt-1">
              <div>
                <label style="margin-top:0">透明度：<span id="rs-a-val" class="text-indigo-600 font-bold">${Math.round(rs.alpha * 100)}%</span></label>
                <input id="rs-a" type="range" min="10" max="100" step="5" value="${Math.round(rs.alpha * 100)}" style="padding:0">
              </div>
              <div>
                <label style="margin-top:0">線條粗細：<span id="rs-w-val" class="text-indigo-600 font-bold">${rs.widthScale.toFixed(1)}x</span></label>
                <input id="rs-w" type="range" min="0.5" max="2.5" step="0.1" value="${rs.widthScale}" style="padding:0">
              </div>
            </div>
          </div>
          <div class="flex gap-2 justify-end mt-4">
            <button class="em-b" id="rs-reset">還原預設</button>
            <span class="flex-1"></span>
            <button class="em-b" id="rs-cx">取消</button>
            <button class="em-b em-p" id="rs-ok">套用並儲存</button>
          </div>`);

        const syncBox = () => {
          const onCus = $('rs-cus').checked;
          $('rs-color-box').className = onCus ? '' : 'opacity-45 pointer-events-none';
        };
        $('rs-cus').onchange = syncBox;
        $('rs-a').oninput = e => { $('rs-a-val').textContent = `${e.target.value}%`; };
        $('rs-w').oninput = e => { $('rs-w-val').textContent = `${parseFloat(e.target.value).toFixed(1)}x`; };
        $('em-mb').querySelectorAll('[data-rpal]').forEach(btn => (btn.onclick = () => {
          $('rs-cus').checked = true;
          syncBox();
          $('rs-c').value = btn.dataset.rpal;
        }));
        $('rs-cx').onclick = closeM;
        $('rs-reset').onclick = async () => {
          try { localStorage.removeItem('tyDispatchRoadStyle'); } catch (e) {}
          if (canEdit() && S[ROAD_STYLE_DOC_ID]) await del('mapStyles', ROAD_STYLE_DOC_ID);
          else { delete S[ROAD_STYLE_DOC_ID]; refresh(); }
          closeM();
        };
        $('rs-ok').onclick = async () => {
          const next = {
            visible: $('rs-vis').checked,
            useCustomColor: $('rs-cus').checked,
            color: $('rs-c').value || '#64748b',
            alpha: Math.max(0.1, Math.min(1, (+$('rs-a').value || 45) / 100)),
            widthScale: Math.max(0.5, Math.min(2.5, parseFloat($('rs-w').value) || 1))
          };
          try { localStorage.setItem('tyDispatchRoadStyle', JSON.stringify(next)); } catch (e) {}
          if (canEdit()) {
            await put('mapStyles', ROAD_STYLE_DOC_ID, next);
          } else {
            S[ROAD_STYLE_DOC_ID] = next;
            refresh();
          }
          closeM();
        };
      }

      function ioDlg() {
        const ed = canEdit();
        openM(`<h2 class="text-lg font-bold mb-2">匯入／匯出</h2>${ed ? `<label>① 匯入改善成果（Excel／CSV）</label><input id="io-x" type="file" accept=".xlsx,.xls,.csv"><div class="text-xs text-slate-500 mt-1">欄位：類別（須與考評項目名稱相同）、名稱、說明、日期、派工單編號、座標（緯度,經度；線以分號分隔）。<a href="#" id="io-t" class="text-indigo-600 underline">下載範本</a></div>
          <label>② 匯入全市道路 GIS（GeoJSON，支援一次多選合併＋自動過濾桃園市境外道路）</label><div class="flex items-center gap-2"><input id="io-r" type="file" accept=".json,.geojson" multiple><button type="button" class="em-b whitespace-nowrap" style="color:#e11d48;border-color:#fda4af" id="io-rc" title="清空已匯入的道路線">清除道路</button></div><div class="text-xs text-slate-500 mt-1">可一次選取多個 Overpass 匯出檔（如 3 個檔），系統會自動去重合併、刪除桃園市境外道路並簡化座標（目前 ${R.length} 條）。</div>` : ''}
          <label>${ed ? '③ ' : ''}匯出與界線重整</label><div class="flex flex-wrap gap-2"><button class="em-b" id="io-ex">匯出 Excel</button><button class="em-b" id="io-eg">匯出 GeoJSON</button><button class="em-b" id="io-osm">重新抓取 OSM 界線</button></div><div id="io-m" class="text-xs text-indigo-600 mt-2 whitespace-pre-wrap"></div><div class="text-right mt-4"><button class="em-b" onclick="window.__emClose()">關閉</button></div>`);
        const m = t => ($('io-m').textContent = t);
        $('io-osm').onclick = async () => {
          m('正在從 OpenStreetMap 重新抓取桃園市與 13 區實際界線⋯');
          await loadOsmBoundaries(true);
          m(osmBoundsState === 'ready' ? `已更新實際 OSM 界線（含 ${osmBounds?.districts?.length || 0} 個行政區）` : '抓取失敗，請稍後再試');
        };
        $('io-ex').onclick = () => {
          const nm = id => items().find(i => i.docId === id)?.name || '';
          const wb = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['類別', '名稱', '說明', '日期', '派工單編號', '型態', '座標'], ...F.map(f => [nm(f.item), f.name, f.desc, f.date, (W.workOrders || []).find(w => w.docId === f.wo)?.id || '', featType(f) === 'line' ? '線' : '點', f.g])]), '改善成果');
          XLSX.writeFile(wb, `改善成果地圖_${Date.now()}.xlsx`);
          m('已匯出 Excel');
        };
        $('io-eg').onclick = () => {
          const feats = F.filter(f => G(f).length > 0).map(f => {
            const tp = featType(f), g = fromG(f.g).map(p => [p[1], p[0]]);
            return { type: 'Feature', properties: { 類別: items().find(i => i.docId === f.item)?.name, 名稱: f.name, 說明: f.desc, 日期: f.date }, geometry: (tp === 'line' && g.length >= 2) ? { type: 'LineString', coordinates: g } : { type: 'Point', coordinates: g[0] } };
          });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([JSON.stringify({ type: 'FeatureCollection', features: feats })]));
          a.download = '改善成果地圖.geojson';
          a.click();
          m('已匯出 GeoJSON');
        };
        if (!ed) return;
        $('io-t').onclick = e => {
          e.preventDefault();
          const wb = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['類別', '名稱', '說明', '日期', '派工單編號', '座標'], [items()[0]?.name || '標線型人行道', '○○路與△△路口', '增設行人專用號誌', '115/06', '', '24.9936,121.3010']]), '範本');
          XLSX.writeFile(wb, '改善成果匯入範本.xlsx');
        };
        $('io-x').onchange = async e => {
          const f = e.target.files[0];
          if (!f) return;
          try {
            const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
            const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
            let n = 0, miss = new Set();
            for (const r of rows) {
              const it = items().find(i => i.name === String(r['類別'] || '').trim());
              if (!it) { miss.add(r['類別']); continue; }
              const g = fromG(r['座標']);
              if (!g.length) { miss.add('（缺座標）'); continue; }
              const woDocId = (W.workOrders || []).find(w => w.id && w.id === String(r['派工單編號'] || '').trim())?.docId || '';
              const existing = woDocId ? getFeatureForWo(it.docId, woDocId) : null;
              if (style(it.docId).type === 'point' && g.length === 1) g.length = 1;
              await put('mapFeatures', existing?.id || uid(), {
                item: it.docId, name: String(r['名稱'] || ''), desc: String(r['說明'] || ''), date: String(r['日期'] || ''),
                wo: woDocId, geomType: g.length >= 2 ? 'line' : '', g: toG(g), by: W.currentUser?.username || '', at: Date.now()
              });
              n++;
            }
            m(`已匯入 ${n} 筆` + (miss.size ? `\n略過（找不到類別或座標）：${[...miss].join('、')}` : ''));
          } catch (err) {
            m('讀取失敗：' + err.message);
          }
        };
        $('io-r').onchange = e => impRoad(e.target.files, m);
        $('io-rc') && ($('io-rc').onclick = () => W.customConfirm('確定要清除目前匯入的所有道路線資料嗎？', async () => {
          try {
            if (cloud()) {
              const old = await fbGetDocs(fbCollection(W.db, 'mapRoads'));
              for (const d of old.docs) await fbDeleteDoc(d.ref);
            }
            R = [];
            dirty = 1;
            m('已清除所有道路線資料');
            renderBar();
          } catch (err) {
            m('清除失敗：' + (err.message || err.code));
          }
        }));
      }

      async function impRoad(fileList, m) {
        const files = fileList instanceof FileList ? Array.from(fileList) : (Array.isArray(fileList) ? fileList : (fileList ? [fileList] : []));
        if (!files.length) return;
        m(`正在讀取 ${files.length} 個道路檔案並檢查桃園市邊界⋯`);
        try {
          if (!osmBounds || (!osmBounds.cityPolys?.length && !osmBounds.citySegs?.length)) {
            m('正在載入 OpenStreetMap 桃園市實際縣市界線以過濾境外道路⋯');
            await loadOsmBoundaries(false);
          }
          const lines = [];
          const seenWayIds = new Set();
          let rawCount = 0;
          let dupCount = 0;
          let outsideCount = 0;

          const getLvl = props => {
            const hw = String(props?.highway || '').toLowerCase();
            if (hw.includes('motorway') || hw.includes('trunk') || hw.includes('primary')) return 1;
            if (hw.includes('secondary')) return 2;
            return 3;
          };
          const add = (cs, lvl) => {
            if (!Array.isArray(cs) || cs.length < 2) return;
            rawCount++;
            const isTwd97 = cs[0][0] > 1000;
            const latLngs = [];
            for (const p of cs) {
              let lng = p[0], lat = p[1];
              if (isTwd97) [lng, lat] = tw(lng, lat);
              if (isFinite(lat) && isFinite(lng)) latLngs.push([lat, lng]);
            }
            // 僅保留桃園市境內的道路區段，自動刪除桃園市境外道路
            const insideSegs = clipCoordsToTaoyuan(latLngs);
            if (!insideSegs.length) {
              outsideCount++;
              return;
            }
            for (const seg of insideSegs) {
              const simplified = simplifyLine(seg, 0.00005);
              if (simplified.length < 2) continue;
              const fl = [];
              for (const [lat, lng] of simplified) {
                fl.push(+lng.toFixed(5), +lat.toFixed(5));
              }
              lines.push({ p: fl, l: lvl });
            }
          };
          const geo = (g, lvl) => {
            if (!g) return;
            if (g.type === 'LineString') add(g.coordinates, lvl);
            else if (g.type === 'MultiLineString') g.coordinates.forEach(c => add(c, lvl));
            else if (g.type === 'GeometryCollection') g.geometries.forEach(subG => geo(subG, lvl));
          };

          for (let idx = 0; idx < files.length; idx++) {
            m(`正在解析第 ${idx + 1}/${files.length} 份檔案（${files[idx].name}）⋯`);
            const j = JSON.parse(await files[idx].text());
            const feats = j.features || [j];
            for (const x of feats) {
              const wayId = x.id || x.properties?.['@id'] || x.properties?.id;
              if (wayId) {
                if (seenWayIds.has(wayId)) {
                  dupCount++;
                  continue;
                }
                seenWayIds.add(wayId);
              }
              geo(x.geometry || x, getLvl(x.properties));
            }
          }

          if (!lines.length) return m('過濾後在桃園市境內找不到有效的線型道路資料');
          const summaryMsg = `共合併 ${files.length} 份檔案（原始 ${rawCount} 條${dupCount ? `，排除重複 ${dupCount} 條` : ''}，已刪除桃園市境外 ${outsideCount} 條），保留境內 ${lines.length} 條道路`;

          if (!cloud()) {
            R = [];
            lines.forEach(item => addRoad(item.p, item.l));
            fit();
            return m(`${summaryMsg}（離線模式，僅此頁面暫存）`);
          }
          m(`${summaryMsg}，正在寫入雲端資料庫⋯`);
          const old = await fbGetDocs(fbCollection(W.db, 'mapRoads'));
          for (const d of old.docs) await fbDeleteDoc(d.ref);
          let buf = [], len = 0, k = 0;
          const flush = async () => {
            if (buf.length) {
              await fbSetDoc(fbDoc(W.db, 'mapRoads', 'r' + String(k++).padStart(4, '0')), { s: JSON.stringify(buf) });
              buf = [];
              len = 0;
            }
          };
          for (const item of lines) {
            const z = item.p.length * 10 + 12;
            if (len + z > 300000) await flush();
            buf.push(item);
            len += z;
          }
          await flush();
          m(`${summaryMsg}，已分 ${k} 份儲存至雲端！`);
        } catch (e) {
          m('匯入失敗：' + (e.message || e.code));
        }
      }

      // 地圖繪製與觸控/滑鼠互動（含節點拖曳微調與即時經緯度提示）
      const X = lng => (lng - V.x) * K * V.z + cw / 2;
      const Y = lat => (V.y - lat) * V.z + ch / 2;
      const LLp = (px, py) => [V.y - (py - ch / 2) / V.z, V.x + (px - cw / 2) / (K * V.z)];

      function fit() {
        fitted = true;
        let b = [121.0, 121.5, 24.65, 25.13];
        if (R.length) {
          b = [1e9, -1e9, 1e9, -1e9];
          R.forEach(r => {
            b[0] = Math.min(b[0], r.b[0]);
            b[1] = Math.max(b[1], r.b[1]);
            b[2] = Math.min(b[2], r.b[2]);
            b[3] = Math.max(b[3], r.b[3]);
          });
        }
        V.x = (b[0] + b[1]) / 2;
        V.y = (b[2] + b[3]) / 2;
        if (cw) V.z = Math.min(cw / ((b[1] - b[0]) * K), ch / (b[3] - b[2])) * 0.9;
        dirty = 1;
      }

      function resize() {
        if (!cv || !wrap || wrap.classList.contains('hidden')) return;
        const r = devicePixelRatio || 1, w = wrap.clientWidth, h = wrap.clientHeight;
        if (!w || !h) return;
        const first = !cw;
        cw = w;
        ch = h;
        cv.width = w * r;
        cv.height = h * r;
        cx.setTransform(r, 0, 0, r, 0, 0);
        if (first && fitted) fit();
        dirty = 1;
      }

      function shp(x, y, s, sh) {
        cx.beginPath();
        if (sh === 'square') cx.rect(x - s, y - s, 2 * s, 2 * s);
        else if (sh === 'diamond') {
          cx.moveTo(x, y - s * 1.3);
          cx.lineTo(x + s * 1.3, y);
          cx.lineTo(x, y + s * 1.3);
          cx.lineTo(x - s * 1.3, y);
          cx.closePath();
        } else if (sh === 'triangle') {
          cx.moveTo(x, y - s * 1.3);
          cx.lineTo(x + s * 1.2, y + s);
          cx.lineTo(x - s * 1.2, y + s);
          cx.closePath();
        } else {
          cx.arc(x, y, s, 0, 7);
        }
      }

      function draw() {
        dirty = 0;
        if (!cw) return;
        const srcCfg = TILE_SOURCES[tileMode] || TILE_SOURCES.osmStandard;
        const isDark = Boolean(srcCfg.dark);
        cx.fillStyle = srcCfg.bg || (isDark ? '#0b1120' : '#f1f5f9');
        cx.fillRect(0, 0, cw, ch);

        const [la0, lo0] = LLp(0, ch), [la1, lo1] = LLp(cw, 0);
        if (srcCfg.url) drawTileLayer(lo0, la1, lo1, la0);

        // 匯入的向量道路線（若有匯入則依自訂道路樣式疊加，不遮蔽底圖文字）
        const roadSt = getRoadStyle();
        if (R.length && roadSt.visible) {
          const sk = Math.max(1, Math.floor(1.2 / (V.z * 1e-4)));
          const baseW = Math.min(2.6, Math.max(0.6, Math.log10(Math.max(V.z, 1000) / 1000) * 0.9)) * (roadSt.widthScale || 1);
          const aBase = Math.max(0.1, Math.min(1, roadSt.alpha ?? 0.45));
          cx.save();
          cx.lineJoin = 'round';
          cx.lineCap = 'round';
          let roadLayers;
          if (roadSt.useCustomColor) {
            roadLayers = [
              { lvl: 3, color: hexToRgba(roadSt.color, aBase * 0.55), width: baseW * 0.7 },
              { lvl: 2, color: hexToRgba(roadSt.color, aBase * 0.78), width: baseW * 1.0 },
              { lvl: 1, color: hexToRgba(roadSt.color, aBase), width: baseW * 1.35 }
            ];
          } else {
            roadLayers = isDark
              ? [
                  { lvl: 3, color: `rgba(148, 163, 184, ${(aBase * 0.5).toFixed(2)})`, width: baseW * 0.7 },
                  { lvl: 2, color: `rgba(148, 163, 184, ${(aBase * 0.75).toFixed(2)})`, width: baseW * 1.0 },
                  { lvl: 1, color: `rgba(203, 213, 225, ${aBase.toFixed(2)})`, width: baseW * 1.35 }
                ]
              : [
                  { lvl: 3, color: `rgba(100, 116, 139, ${(aBase * 0.45).toFixed(2)})`, width: baseW * 0.7 },
                  { lvl: 2, color: `rgba(71, 85, 105, ${(aBase * 0.72).toFixed(2)})`, width: baseW * 1.0 },
                  { lvl: 1, color: `rgba(51, 65, 85, ${aBase.toFixed(2)})`, width: baseW * 1.35 }
                ];
          }
          for (const rl of roadLayers) {
            cx.strokeStyle = rl.color;
            cx.lineWidth = rl.width;
            cx.beginPath();
            for (const r of R) {
              if ((r.l || 2) !== rl.lvl) continue;
              if (r.b[1] < lo0 || r.b[0] > lo1 || r.b[3] < la0 || r.b[2] > la1) continue;
              const p = r.p, n = p.length;
              cx.moveTo(X(p[0]), Y(p[1]));
              for (let i = 2; i < n - 2; i += 2 * sk) cx.lineTo(X(p[i]), Y(p[i + 1]));
              cx.lineTo(X(p[n - 2]), Y(p[n - 1]));
            }
            cx.stroke();
          }
          cx.restore();
        }

        // 繪製實際 OpenStreetMap 桃園市與 13 區界線
        drawTaoyuanBoundary();

        const vis = getVisibleFeatures();
        for (const f of vis) {
          if (drawCtx && drawCtx.featId && drawCtx.featId === f.id) continue; // 正在編輯中的案件以編輯預覽樣式繪製
          const s = style(f.item), g = G(f), tp = featType(f);
          if (!g.length) continue;
          const sl = sel && sel.id === f.id, z = +s.size || 6;
          if (tp === 'line' && g.length >= 2) {
            cx.beginPath();
            g.forEach((p, i) => (i ? cx.lineTo(X(p[1]), Y(p[0])) : cx.moveTo(X(p[1]), Y(p[0]))));
            cx.lineCap = 'round';
            if (sl) { cx.strokeStyle = '#fff'; cx.lineWidth = z + 5; cx.setLineDash([]); cx.stroke(); }
            cx.strokeStyle = s.color;
            cx.lineWidth = z;
            cx.setLineDash(s.dash ? [z * 2, z * 1.5] : []);
            cx.stroke();
            cx.setLineDash([]);
            if (sl) {
              g.forEach(p => {
                cx.beginPath();
                cx.arc(X(p[1]), Y(p[0]), 4.5, 0, 7);
                cx.fillStyle = '#fff';
                cx.fill();
                cx.strokeStyle = s.color;
                cx.lineWidth = 2;
                cx.stroke();
              });
            }
          } else {
            const px = X(g[0][1]), py = Y(g[0][0]);
            shp(px, py, z + (sl ? 3 : 0), s.shape);
            cx.fillStyle = s.color;
            cx.fill();
            cx.strokeStyle = '#fff';
            cx.lineWidth = sl ? 3 : 1.5;
            cx.stroke();
            if (tp === 'line') {
              cx.beginPath();
              cx.arc(px, py, z + 5, 0, 7);
              cx.strokeStyle = s.color;
              cx.lineWidth = 1.5;
              cx.setLineDash([3, 3]);
              cx.stroke();
              cx.setLineDash([]);
            }
          }
        }

        // 正在點選/繪製中的即時預覽（含可拖曳節點標記）
        if (drawCtx && pts.length) {
          const s = style(drawCtx.itemId);
          const z = +s.size || 5;
          if (drawCtx.geomType === 'line' && pts.length >= 2) {
            cx.beginPath();
            pts.forEach((p, i) => (i ? cx.lineTo(X(p[1]), Y(p[0])) : cx.moveTo(X(p[1]), Y(p[0]))));
            cx.strokeStyle = '#fff';
            cx.lineWidth = z + 4;
            cx.lineCap = 'round';
            cx.stroke();
            cx.strokeStyle = s.color;
            cx.lineWidth = z;
            cx.setLineDash([7, 4]);
            cx.stroke();
            cx.setLineDash([]);
          }
          pts.forEach((p, idx) => {
            const px = X(p[1]), py = Y(p[0]);
            cx.beginPath();
            cx.arc(px, py, drawCtx.geomType === 'point' ? Math.max(7, z + 2) : 6, 0, 7);
            cx.fillStyle = drawCtx.geomType === 'point' ? s.color : '#fff';
            cx.fill();
            cx.strokeStyle = drawCtx.geomType === 'point' ? '#fff' : '#e11d48';
            cx.lineWidth = 2.5;
            cx.stroke();
            if (drawCtx.geomType === 'line') {
              cx.fillStyle = isDark ? '#f8fafc' : '#0f172a';
              cx.font = 'bold 10px sans-serif';
              cx.fillText(String(idx + 1), px + 8, py - 6);
            }
          });
        }

        // 繪製地址/路名搜尋定位圖釘
        if (searchPin && isFinite(searchPin.lat) && isFinite(searchPin.lng)) {
          const spx = X(searchPin.lng);
          const spy = Y(searchPin.lat);
          cx.save();
          cx.beginPath();
          cx.arc(spx, spy, 14, 0, 7);
          cx.fillStyle = 'rgba(225, 29, 72, 0.18)';
          cx.fill();
          cx.lineWidth = 2;
          cx.strokeStyle = '#e11d48';
          cx.stroke();

          cx.beginPath();
          cx.arc(spx, spy, 6, 0, 7);
          cx.fillStyle = '#e11d48';
          cx.fill();
          cx.strokeStyle = '#ffffff';
          cx.lineWidth = 2;
          cx.stroke();

          const tag = `📍 ${searchPin.label}`;
          cx.font = 'bold 12px sans-serif';
          const twW = cx.measureText(tag).width + 14;
          const bx = Math.max(8, Math.min(cw - twW - 8, spx - twW / 2));
          const by = Math.max(46, spy - 32);
          cx.fillStyle = 'rgba(15, 23, 42, 0.88)';
          cx.fillRect(bx, by, twW, 22);
          cx.fillStyle = '#ffffff';
          cx.fillText(tag, bx + 7, by + 15);
          cx.restore();
        }
      }

      function loop() {
        if (dirty) draw();
        requestAnimationFrame(loop);
      }

      function zoomAt(px, py, f) {
        const [la, lo] = LLp(px, py);
        V.z = Math.min(4e6, Math.max(300, V.z * f));
        V.x = lo - (px - cw / 2) / (K * V.z);
        V.y = la + (py - ch / 2) / V.z;
        dirty = 1;
      }

      function segD(px, py, ax, ay, bx, by) {
        const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
        return Math.hypot(px - ax - t * dx, py - ay - t * dy);
      }

      function hit(px, py) {
        let best = null, bd = 15;
        for (const f of getVisibleFeatures()) {
          const tp = featType(f), g = G(f);
          let d = 1e9;
          if (tp === 'line' && g.length >= 2) {
            for (let i = 0; i < g.length - 1; i++) d = Math.min(d, segD(px, py, X(g[i][1]), Y(g[i][0]), X(g[i + 1][1]), Y(g[i + 1][0])));
          } else if (g[0]) {
            d = Math.hypot(px - X(g[0][1]), py - Y(g[0][0]));
          }
          if (d < bd) { bd = d; best = f; }
        }
        return best;
      }

      function hitDrawVertex(px, py) {
        if (!drawCtx || !pts.length) return -1;
        for (let i = 0; i < pts.length; i++) {
          if (Math.hypot(px - X(pts[i][1]), py - Y(pts[i][0])) <= 12) return i;
        }
        return -1;
      }

      function mclick(px, py) {
        const ll = LLp(px, py);
        if (drawCtx && canEdit()) {
          if (drawCtx.geomType === 'line') {
            pts.push(ll);
          } else {
            pts = [ll];
          }
          renderBar();
          dirty = 1;
          return;
        }
        sel = hit(px, py);
        showInfo();
        dirty = 1;
      }

      function bindPointer() {
        const ptr = new Map();
        let mv = 0, pd = 0, dragVtx = -1;
        const dd = () => { const a = [...ptr.values()]; return Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); };
        const rc = e => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
        cv.addEventListener('pointerdown', e => {
          cv.setPointerCapture(e.pointerId);
          const p = rc(e);
          ptr.set(e.pointerId, p);
          mv = 0;
          dragVtx = ptr.size === 1 ? hitDrawVertex(p[0], p[1]) : -1;
          if (ptr.size === 2) pd = dd();
        });
        cv.addEventListener('pointermove', e => {
          const n = rc(e);
          hoverLL = LLp(n[0], n[1]);
          const coordEl = $('em-coord');
          if (coordEl) coordEl.textContent = `座標：${hoverLL[0].toFixed(5)}, ${hoverLL[1].toFixed(5)}`;

          if (!ptr.has(e.pointerId)) return;
          const o = ptr.get(e.pointerId);
          ptr.set(e.pointerId, n);
          if (dragVtx >= 0 && ptr.size === 1) {
            pts[dragVtx] = LLp(n[0], n[1]);
            mv = 99;
            dirty = 1;
            return;
          }
          if (ptr.size === 2) {
            const d = dd(), a = [...ptr.values()];
            zoomAt((a[0][0] + a[1][0]) / 2, (a[0][1] + a[1][1]) / 2, d / pd);
            pd = d;
            mv = 99;
          } else {
            const dx = n[0] - o[0], dy = n[1] - o[1];
            mv += Math.abs(dx) + Math.abs(dy);
            V.x -= dx / (K * V.z);
            V.y += dy / V.z;
            dirty = 1;
          }
        });
        cv.addEventListener('pointerup', e => {
          const was = ptr.size, p = rc(e);
          ptr.delete(e.pointerId);
          const wasVtx = dragVtx >= 0;
          dragVtx = -1;
          if (was === 1 && !wasVtx && mv < 6) mclick(p[0], p[1]);
        });
        cv.addEventListener('pointercancel', e => { ptr.delete(e.pointerId); dragVtx = -1; });
        cv.addEventListener('wheel', e => {
          e.preventDefault();
          const p = rc(e);
          zoomAt(p[0], p[1], e.deltaY < 0 ? 1.25 : 0.8);
        }, { passive: false });
      }

      // 供外部（數量統計卡片與考評明細視窗）呼叫的整合介面
      W.evalMap = {
        ensureInit: init,
        getFeatureForWo,
        getStyle: style,
        getEffectiveType: featType,
        openWoMapEditor,
        startWoMapPick,
        focusWoOnMap,
        focusCategoryOnMap,
        openStyleEditor: styleDlg,
        onDashboardRendered: () => {
          decorate();
          if (inited) {
            renderBar();
            renderLayers();
            dirty = 1;
          }
        }
      };

      // 啟動初始化
      build();
    })();
};
