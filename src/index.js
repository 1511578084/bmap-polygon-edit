let pointSize = 6

/**
 * 点密集时的碰撞避让参数
 * - pointCollisionGap：两个控制点方块的屏幕间距小于该值时视为冲突（单位 px），
 *   该间距不随层级变化，固定值能保证「可见点间距 ≈ pointSize*2 + gap」，不会因缩放被撑开
 * - pointLodFullZoom：zoom 大于等于该值时始终渲染全部点
 * - pointLodMinVisible：可见点少于该值时按「最大空档优先」补点
 */
let pointCollisionGap = 2
let pointLodFullZoom = 16
/** 低层级下最少保留的控制点数量，避免缩得太小后完全看不出路径 */
let pointLodMinVisible = 4

/**
 * 内环最少保留点数：右键删点后内环剩余点数小于等于该值时，直接把整个内环删掉。
 * 内环几何上至少要 3 个点才能构成有效环，0 表示按默认值 3 处理。
 */
let innerRingMinPoints = 0

function tp({ lat, lng }) {
  // 如果是百度墨卡托米制坐标,需要转一下
  if (lat > 90 && lng > 180) {
    const mcPoint = new BMapGL.Point(lng, lat)
    const point = BMapGL.Projection.convertMC2LL(mcPoint)
    return new BMapGL.Point(point.lng, point.lat)
  }
  return new BMapGL.Point(lng, lat)
}
function transferPoint(point) {
  if (Array.isArray(point)) {
    return point.map(item => {
      // 获取百度坐标
      const { lat, lng, latLng } = item
      if (latLng) return tp(latLng)
      return tp({ lat, lng })
    })
  } else {
    // 获取百度坐标
    const { lat, lng, latLng } = point
    if (latLng) return tp(latLng)
    return tp({ lat, lng })
  }
}

/**
 * 鼠标事件坐标 → 地图容器内坐标。
 * 不能直接用 e.offsetX：offsetX 是相对「事件目标元素」的，
 * 当点位上方有百度自己的标注 / 控件时，目标不是本插件的 canvas，offsetX 会整体偏移，
 * 表现为点在那个位置却点不中控制点（拖动没反应）。
 */
function eventXY(map, e) {
  if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
    const rect = map.getContainer().getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }
  return { x: e.offsetX, y: e.offsetY }
}

function cMouseDown(e, onlyReal) {
  const map = this.map
  const pxsArr = this.__pxs
  const { x, y } = eventXY(map, e)
  // 判断落在哪个路径上
  this.__currentLineIdx = 0
  // 判断落点在哪个点上（隐藏的点不参与命中，避免点到看不见的点）
  this.__currentIdx = null
  const lod = this.__pxLod || []

  /**
   * 在某个环内找命中点：取「中心离点击位置最近」的可见点。
   * 不能按下标倒序返回第一个命中：点数密集时虚点（中点）的方块与两端实点几乎重合，
   * 倒序只会稳定命中其中一侧，另一侧（经常是虚点）就永远拖不动。
   * onlyReal 为 true 时只看实点（右键删点用，避免删到虚点）。
   */
  const hitInRing = (pxs, allowed, onlyReal) => {
    let bestIdx = -1
    let bestDist = Infinity
    for (let i = 0; i < pxs.length; i++) {
      if (onlyReal && i % 2 !== 0) continue
      if (allowed.length && allowed[i] === 0) continue
      const point = pxs[i]
      const dx = x - point.x
      const dy = y - point.y
      if (dx < -pointSize || dx > pointSize || dy < -pointSize || dy > pointSize) continue
      const dist = dx * dx + dy * dy
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = i
      }
    }
    if (bestIdx < 0) return null
    // 末点是首点的闭合副本，归到 0
    return bestIdx === pxs.length - 1 ? 0 : bestIdx
  }

  for (let index = 0; index < pxsArr.length; index++) {
    const pxs = pxsArr[index]
    if (!pxs || !pxs.length) continue
    const idx = hitInRing(pxs, lod[index] || [], onlyReal)
    if (idx !== null) {
      this.__currentLineIdx = index
      this.__currentIdx = idx
      break
    }
  }
  // 落在节点上就禁止拖动
  if (typeof this.__currentIdx === 'number') {
    map.disableDragging()
    this.__canvas.style.zIndex = 5
  } else {
    map.enableDragging()
    this.__canvas.style.zIndex = 3
  }
}

function cMouseMove(e) {
  // 落在点上
  if (typeof this.__currentIdx === 'number') {
    const map = this.map
    const pxs = this.__pxs[this.__currentLineIdx]
    // renderCanvas / 外部 setPath 可能使 __pxs 与 __currentIdx 短暂不同步，避免读 undefined.realIdx
    if (!pxs || !pxs.length || this.__currentIdx < 0 || this.__currentIdx >= pxs.length) {
      return
    }
    const { x, y } = eventXY(map, e)
    const isReal = this.__currentIdx % 2 === 0
    if (isReal) {
      // 是实点，更新该实点的坐标位置
      const realIdx = pxs[this.__currentIdx].realIdx
      const newPoint = map.pixelToPoint(new BMapGL.Pixel(x, y))
      // 判断是否是镂空多边形
      const allPoints = this.__drawPolygon.getPoints().map(transferPoint)
      const isHollow = allPoints.some(point => Array.isArray(point))
      // pxs 是缓存下来的普通 {x, y} 对象（不是 BMapGL.Pixel），不能用 equals 判断闭合
      const isClosed = pxs.length > 1 && pxs[0].x === pxs[pxs.length - 1].x && pxs[0].y === pxs[pxs.length - 1].y

      if (isHollow) {
        // 镂空多边形，需要传入路径索引
        this.__drawPolygon.setPositionAt(realIdx, newPoint, this.__currentLineIdx)
        if (this.__currentIdx === 0 && isClosed) {
          // 首尾点一致，同时更新尾点
          this.__drawPolygon.setPositionAt(pxs[pxs.length - 1].realIdx, newPoint, this.__currentLineIdx)
        }
      } else {
        // 单面多边形，不传路径索引。如果传路径索引，百度会报错
        this.__drawPolygon.setPositionAt(realIdx, newPoint)
        if (this.__currentIdx === 0 && isClosed) {
          // 首尾点一致，同时更新尾点
          this.__drawPolygon.setPositionAt(pxs[pxs.length - 1].realIdx, newPoint)
        }
      }
      if (this.__renderCanvasNow) {
        // 路径已变：setPositionAt 的包装已负责失效缓存，这里只需重绘
        this.__renderCanvasNow()
      }
    } else {
      // 是虚点，插入两个
      const prevPx = pxs[this.__currentIdx - 1]
      if (!prevPx || typeof prevPx.realIdx !== 'number') {
        return
      }
      if (this.__renderCanvasNow) this.__renderCanvasNow(true, { x, y, realIdx: prevPx.realIdx })
    }
  }
}

function cMouseUp(e) {
  this.__canvas.style.zIndex = 3
  if (typeof this.__currentIdx === 'number') {
    const polygon = this
    const map = this.map
    const pxs = this.__pxs[polygon.__currentLineIdx]
    if (!pxs || !pxs.length) {
      polygon.__currentIdx = null
      polygon.__currentLineIdx = 0
      map.enableDragging()
      return
    }
    // 如果是虚点，要去更新多边形的路径
    const isSham = this.__currentIdx % 2 !== 0
    let points = []
    const allPoints = polygon.__drawPolygon.getPoints().map(transferPoint)
    if (allPoints.some(point => Array.isArray(point))) {
      points = allPoints[polygon.__currentLineIdx]
    } else {
      points = allPoints
    }
    if (isSham) {
      const { x, y } = eventXY(map, e)
      const prevPx = pxs[this.__currentIdx - 1]
      if (!prevPx || typeof prevPx.realIdx !== 'number') {
        polygon.__currentIdx = null
        polygon.__currentLineIdx = 0
        map.enableDragging()
        return
      }
      const realIdx = prevPx.realIdx
      points.splice(realIdx + 1, 0, map.pixelToPoint(new BMapGL.Pixel(x, y)))
      // 缓存失效由 __drawPolygon.setPath 的包装负责
      polygon.__drawPolygon.setPath(allPoints)
      if (polygon.__renderCanvasNow) polygon.__renderCanvasNow()
    }
    polygon.setPath(allPoints)
    polygon.__currentIdx = null
    polygon.__currentLineIdx = 0
    this.dispatchEvent('lineupdate', { target: this, custom: true })
    map.enableDragging()
  }
}

function hexToRgba(hex, opacity = 1) {
  const isShort = hex.length === 3
  const matchs = hex.substr(1).match(new RegExp(`(\\S{${isShort ? 1 : 2}})`, 'g'))
  if (!matchs) return ''
  return `rgba(${parseInt(matchs[0], 16)}, ${parseInt(matchs[1], 16)}, ${parseInt(matchs[2], 16)}, ${opacity})`
}

/** 是否与已占用的方块冲突（可指定避让间距） */
function rectConflicts(px, occupied, gap) {
  const half = pointSize + gap
  const xs = px.x - half
  const xe = px.x + half
  const ys = px.y - half
  const ye = px.y + half
  for (let i = 0; i < occupied.length; i++) {
    const rect = occupied[i]
    if (xs <= rect.xe && xe >= rect.xs && ys <= rect.ye && ye >= rect.ys) return true
  }
  return false
}

function occupyPoint(px, occupied, gap) {
  const half = pointSize + gap
  occupied.push({ xs: px.x - half, xe: px.x + half, ys: px.y - half, ye: px.y + half })
}

/**
 * 把实点像素数组展开成「实点 + 虚点（中点）」交替数组，并写入 realIdx。
 *
 * 原实现用 reduce + pre.concat，每次迭代都复制整个数组，复杂度 O(n²)；
 * 这里改为一次 push，线性完成。行为与原来完全一致：
 * - realIdx 记录该点在本环真实路径中的下标；
 * - 拖动中的虚点（shamInfo）使用鼠标位置，而不是两端的中点。
 *
 * @param rawPxs 本环实点的像素坐标
 * @param llRing 本环的经纬度点（用于计算中点）
 * @param map 地图实例
 * @param shamInfo 拖拽中的虚点信息 { x, y, realIdx }，无则为 null
 */
function buildPointRing(rawPxs, midPxs, shamInfo) {
  const result = []
  for (let i = 0; i < rawPxs.length; i++) {
    const item = rawPxs[i]
    item.realIdx = i
    result.push(item)
    // 最后一个实点后面没有边，不补虚点
    if (i + 1 >= rawPxs.length) continue
    if (shamInfo && shamInfo.realIdx === i) {
      result.push(new BMapGL.Pixel(shamInfo.x, shamInfo.y))
      continue
    }
    result.push(midPxs[i])
  }
  return result
}

/**
 * 计算当前层级下应当渲染的点，返回与 pxs 等长的标记数组（1 显示 / 0 隐藏）。
 *
 * 纯前向贪心：按路径顺序逐个命中（不与已命中项冲突），保证存活的点本身保持凸性，
 * 不会出现「跳过 A 保留 B、再保留 C」导致的线段回折。
 * 虚点（中点）不占碰撞盒，两端实点都隐藏时才隐藏，避免密集时整条边被压没。
 *
 * 层级越低避让间距越大：低层级下控制点数量随 zoom 递减，缩放时不会显得拥挤。
 * 隐藏只影响绘制与命中区域，编辑能力不变：移除/新增始终按 realIdx 作用在真实路径上。
 *
 * @param pxs 当前环的像素点（实/虚交替）
 * @param zoom 当前缩放层级
 * @param pinnedIdx 需强制显示的点下标（拖拽中/选中的点），-1 表示没有
 */
function computeLodVisible(pxs, zoom, pinnedIdx) {
  const allowed = new Array(pxs.length).fill(1)
  if (zoom >= pointLodFullZoom) return allowed

  // 避让间距不随层级放大：点位本就密集时，放大间距会把仅存的几个点撑得很开
  const gap = pointCollisionGap
  const occupied = []
  let hasHit = false

  for (let i = 0; i < pxs.length; i++) {
    if (i % 2 !== 0) continue // 实点先算，虚点最后统一处理
    const point = pxs[i]
    if (i === pinnedIdx || !rectConflicts(point, occupied, gap)) {
      allowed[i] = 1
      occupyPoint(point, occupied, gap)
      hasHit = true
    } else {
      allowed[i] = 0
    }
  }

  // 全部被隐藏时至少保留第一个点，避免完全看不见
  if (!hasHit && pxs.length) {
    allowed[0] = 1
  }

  // 可见点太少时补点：优先填「离现有可见点最远」的那个，保证空档均匀变大而不出现单个大缺口
  const realCount = pxs.length ? Math.ceil(pxs.length / 2) : 0
  const minVisible = Math.min(pointLodMinVisible, realCount)
  let visibleCount = 0
  for (let i = 0; i < pxs.length; i += 2) if (allowed[i]) visibleCount++
  while (visibleCount < minVisible) {
    let bestIdx = -1
    let bestDist = -1
    for (let i = 0; i < pxs.length; i += 2) {
      if (allowed[i]) continue
      // 到最近可见实点的像素距离
      let nearest = Infinity
      for (let j = 0; j < pxs.length; j += 2) {
        if (!allowed[j]) continue
        const dx = pxs[i].x - pxs[j].x
        const dy = pxs[i].y - pxs[j].y
        const dist = dx * dx + dy * dy
        if (dist < nearest) nearest = dist
      }
      if (nearest > bestDist) {
        bestDist = nearest
        bestIdx = i
      }
    }
    if (bestIdx < 0) break
    allowed[bestIdx] = 1
    visibleCount++
  }

  for (let i = 1; i < pxs.length; i += 2) {
    const prevAllowed = i - 1 >= 0 && allowed[i - 1] === 1
    const nextAllowed = i + 1 < pxs.length && allowed[i + 1] === 1
    allowed[i] = prevAllowed || nextAllowed ? 1 : 0
  }
  return allowed
}

/**
 * 清空点缓存：路径变化后必须调用，否则会画出旧位置。
 */
function invalidatePointCache(polygon) {
  polygon.__llCache = null
  polygon.__pxCache = null
}

/**
 * 获取（并缓存）转换后的经纬度点。
 * getPoints() + transferPoint 每帧都会新建一批 BMapGL.Point，是拖动时的 GC 压力来源；
 * 路径不变时直接复用。
 */
function getCachedLLPoints(polygon) {
  if (!polygon.__llCache) {
    polygon.__llCache = polygon.__drawPolygon.getPoints().map(transferPoint)
  }
  return polygon.__llCache
}

/** 为每个环计算像素点与「虚点（中点）」像素，一次投影后缓存 */
function buildPixelCache(llRings, map) {
  return llRings.map(ring => {
    // 坐标数值必须拷贝：不同实现的 pointToPixel 可能返回复用对象，
    // 直接引用会导致所有点指向同一像素
    const pts = ring.map(point => {
      const px = map.pointToPixel(point)
      return { x: px.x, y: px.y }
    })
    const mids = []
    for (let i = 0; i + 1 < ring.length; i++) {
      const cur = ring[i]
      const next = ring[i + 1]
      const px = map.pointToPixel(new BMapGL.Point((cur.lng + next.lng) / 2, (cur.lat + next.lat) / 2))
      mids.push({ x: px.x, y: px.y })
    }
    return { pts, mids }
  })
}

/** 缓存整体平移（拖动地图时所有点位移相同） */
function shiftPixelCache(rings, dx, dy) {
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r]
    for (let i = 0; i < ring.pts.length; i++) {
      ring.pts[i].x += dx
      ring.pts[i].y += dy
    }
    for (let i = 0; i < ring.mids.length; i++) {
      ring.mids[i].x += dx
      ring.mids[i].y += dy
    }
  }
}

/**
 * 获取（并缓存）像素坐标（方案 C 的核心）。
 *
 * - 缩放层级、画布尺寸都没变、只是地图平移时：所有点的像素位移一致，
 *   直接对缓存做整体平移，避免逐点 pointToPixel（大围栏拖动时最贵的一步）；
 * - 层级或尺寸变化：重新投影并重建缓存。
 *
 * 平移量用「探测点实测」得到，而不是从地图中心推算：
 * 取缓存中第一个点为探测点，每帧对它重新投影，与缓存中的像素做差即为整体位移。
 * 这样不依赖投影公式的线性假设，也不会因多次拖动累积误差。
 */
function getCachedPixelRings(polygon, llRings, map) {
  const cvSize = map.getSize()
  const zoom = map.getZoom()
  const cache = polygon.__pxCache
  const sameView = cache && cache.zoom === zoom && cache.w === cvSize.width && cache.h === cvSize.height

  if (sameView && cache.rings.length && cache.rings[0].pts.length && cache.probeLl) {
    const probe = map.pointToPixel(new BMapGL.Point(cache.probeLl.lng, cache.probeLl.lat))
    if (probe) {
      const dx = probe.x - cache.probeX
      const dy = probe.y - cache.probeY
      if (dx !== 0 || dy !== 0) shiftPixelCache(cache.rings, dx, dy)
      cache.probeX = probe.x
      cache.probeY = probe.y
    }
    return cache.rings
  }

  const rings = buildPixelCache(llRings, map)
  // 探测点取其经纬度与缓存像素，后续每帧用它测位移
  const probeLl = llRings[0] && llRings[0][0] ? { lng: llRings[0][0].lng, lat: llRings[0][0].lat } : null
  polygon.__pxCache = {
    zoom,
    w: cvSize.width,
    h: cvSize.height,
    probeLl,
    probeX: rings[0] && rings[0].pts[0] ? rings[0].pts[0].x : 0,
    probeY: rings[0] && rings[0].pts[0] ? rings[0].pts[0].y : 0,
    rings
  }
  return rings
}

function renderCanvas(isSham, shamInfo) {
  const polygon = this
  const map = polygon.map
  const cvSize = map.getSize()
  // 获取路径点（有缓存，路径不变时不重复 new BMapGL.Point）
  const points = getCachedLLPoints(polygon)

  // 转换为像素位置
  const ctx = polygon.__canvas.getContext('2d')
  ctx.clearRect(0, 0, cvSize.width, cvSize.height)

  let llRings = []
  polygon.__pxs = []

  if (points.some(item => Array.isArray(item))) {
    // 镂空多边形格式：[[外环], [内环1], [内环2], ...]
    llRings = points
  } else {
    // 单面多边形
    llRings = [points]
  }

  // 像素坐标走缓存：平移时只做整体位移，缩放时才重新投影
  const pxRings = getCachedPixelRings(polygon, llRings, map)
  let outPxs = pxRings[0].pts
  const innerPxRings = pxRings.slice(1)
  const { fillColor, fillOpacity, strokeColor, strokeOpacity, strokeWeight } = polygon.__polyOptions

  // 画镂空多边形的线
  ctx.beginPath()
  ctx.moveTo(outPxs[0].x, outPxs[0].y)
  outPxs.forEach((point, i) => {
    // 虚点拖动时，要将虚点插入
    if (polygon.__currentLineIdx === 0 && typeof isSham === 'boolean' && shamInfo && shamInfo.realIdx + 1 === i) {
      const { x, y } = shamInfo
      ctx.lineTo(x, y)
      ctx.lineTo(point.x, point.y)
    } else {
      ctx.lineTo(point.x, point.y)
    }
  })
  ctx.closePath()

  innerPxRings.forEach((innerRing, index) => {
    const innerPxs = innerRing.pts
    if (innerPxs.length) ctx.moveTo(innerPxs[0].x, innerPxs[0].y)
    innerPxs.forEach((point, i) => {
      // 虚点拖动时，要将虚点插入
      // 内环的索引需要+1，因为__currentLineIdx为0时是外环
      if (polygon.__currentLineIdx === index + 1 && typeof isSham === 'boolean' && shamInfo && shamInfo.realIdx + 1 === i) {
        const { x, y } = shamInfo
        ctx.lineTo(x, y)
        ctx.lineTo(point.x, point.y)
      } else {
        ctx.lineTo(point.x, point.y)
      }
    })
    ctx.closePath()
  })

  ctx.lineWidth = strokeWeight
  ctx.fillStyle = hexToRgba(fillColor, fillOpacity)
  ctx.strokeStyle = hexToRgba(strokeColor, strokeOpacity)
  ctx.fill('evenodd')
  ctx.stroke()

  // 画镂空外边形的点：先补齐虚点，再做层级碰撞避让
  outPxs = buildPointRing(
    outPxs,
    pxRings[0].mids,
    polygon.__currentLineIdx === 0 && typeof isSham === 'boolean' && shamInfo ? shamInfo : null
  )
  polygon.__pxs.push(outPxs)

  innerPxRings.forEach((innerRing, index) => {
    const innerShamInfo =
      polygon.__currentLineIdx === index + 1 && typeof isSham === 'boolean' && shamInfo ? shamInfo : null
    const innerPxs = buildPointRing(innerRing.pts, innerRing.mids, innerShamInfo)
    polygon.__pxs.push(innerPxs)
  })

  // 统一绘制控制点：点位密集时按层级做碰撞避让。
  // __pxs 仍保留全部点，命中/新增/删除的索引逻辑不受影响，只是隐藏的点不再响应命中。
  const zoom = map.getZoom()
  polygon.__pxLod = []
  polygon.__pxs.forEach((ringPxs, ringIndex) => {
    // 拖拽中/选中的点始终显示，保证还能继续操作
    const pinnedIdx =
      polygon.__currentLineIdx === ringIndex && typeof polygon.__currentIdx === 'number' ? polygon.__currentIdx : -1
    const allowed = computeLodVisible(ringPxs, zoom, pinnedIdx)
    polygon.__pxLod[ringIndex] = allowed

    ctx.beginPath()
    ctx.lineWidth = 1
    ringPxs.forEach((point, i) => {
      if (!allowed[i]) return
      ctx.fillStyle = `rgba(255, 255, 255, ${1 - (i % 2)})`
      ctx.fillRect(point.x - pointSize, point.y - pointSize, pointSize * 2, pointSize * 2)
      ctx.fill()
      ctx.strokeRect(point.x - pointSize, point.y - pointSize, pointSize * 2, pointSize * 2)
      ctx.strokeStyle = 'rgba(0, 0, 0, 1)'
      ctx.stroke()
    })
    ctx.closePath()
  })
}

function customEdit(polygon) {
  // 已在编辑中（重复 enableEditing）时直接返回：
  // 否则会再建一块 canvas、再绑一套监听，旧 canvas 留在容器里且再也不会被移除。
  if (polygon.__canvas) return
  const map = polygon.map
  // 创建canvas层
  const container = map.getContainer()
  const cSize = map.getContainerSize()
  const cvSize = map.getSize()
  const canvas = document.createElement('canvas')
  canvas.width = cvSize.width
  canvas.height = cvSize.height
  canvas.style.position = 'absolute'
  canvas.style.left = 0
  canvas.style.top = 0
  canvas.style.zIndex = 3
  canvas.style.width = cSize.width + 'px'
  canvas.style.height = cSize.height + 'px'
  container.appendChild(canvas)
  polygon.__canvas = canvas
  // 创建替身多边形，用来存储中间数据，否则会频繁触发多边形更新事件
  const points = polygon.getPoints()
  const polyOptions = {
    fillColor: polygon.getFillColor(),
    fillOpacity: polygon.getFillOpacity(),
    strokeColor: polygon.getStrokeColor(),
    strokeOpacity: polygon.getStrokeOpacity(),
    strokeWeight: polygon.getStrokeWeight()
  }

  const polyline = points.map(transferPoint)
  // 处理镂空多边形的路径转换
  let drawPolyline = polyline
  if (Array.isArray(polyline[0])) {
    // 镂空多边形，需要递归转换
    drawPolyline = polyline.map(ring => ring.map(item => new BMapGL.Point(item.lng, item.lat)))
  } else {
    // 单面多边形
    drawPolyline = polyline.map(item => new BMapGL.Point(item.lng, item.lat))
  }
  const drawPolygon = new BMapGL.Polygon(drawPolyline)
  const rawRenderCanvas = renderCanvas.bind(polygon)

  /**
   * rAF 合并重绘：zooming / moving / dragging 常常在同一帧内各触发一次，
   * 直接重绘会导致一帧画两遍（大围栏下表现为点位滞后、闪烁）。
   * 这里只置脏标记，统一在下一帧绘制一次。
   */
  let renderRafId = null
  let dirty = false
  const bindRenderCanvas = () => {
    dirty = true
    if (renderRafId !== null) return
    renderRafId = requestAnimationFrame(() => {
      renderRafId = null
      if (!dirty) return
      dirty = false
      rawRenderCanvas()
    })
  }

  /** 立即重绘并取消待执行的合并帧（拖点等需要同步更新的场景用） */
  const renderCanvasNow = (...args) => {
    if (renderRafId !== null) {
      cancelAnimationFrame(renderRafId)
      renderRafId = null
    }
    dirty = false
    rawRenderCanvas(...args)
  }

  polygon.__polyOptions = polyOptions
  polygon.__drawPolygon = drawPolygon
  polygon.__currentLineIdx = 0
  // 供 cMouseMove / cMouseUp 在拖点、插点时同步重绘（不能等合并帧，否则拖拽有滞后）
  polygon.__renderCanvasNow = renderCanvasNow
  // 包装 setPath：只包一层，__disableEditing 时还原。
  // 不能在每次 enableEditing 时直接以「当前 setPath」为 origin 再包一层且不还原，
  // 否则反复编辑会叠加闭包链：内存持续增长，且一次 setPath 触发 N 次替身 setPath 与重绘。
  polygon.__originSetPath = polygon.setPath
  polygon.setPath = function(points) {
    if (this.__drawPolygon) {
      // 缓存的失效由 __drawPolygon.setPath 的包装负责，这里只同步数据并重绘
      this.__drawPolygon.setPath(points)
      bindRenderCanvas()
    }
    polygon.__originSetPath.call(this, points)
  }

  // 统一收口：替身多边形的两个写入口（setPath / setPositionAt）都自动失效缓存，
  // 无论内部还是外部调用都不会画出旧坐标，不依赖调用方自觉。
  const originDrawSetPath = drawPolygon.setPath
  drawPolygon.setPath = function(...args) {
    const result = originDrawSetPath.apply(this, args)
    invalidatePointCache(polygon)
    return result
  }
  const originSetPositionAt = drawPolygon.setPositionAt
  drawPolygon.setPositionAt = function(...args) {
    const result = originSetPositionAt.apply(this, args)
    invalidatePointCache(polygon)
    return result
  }
  // 绑定事件
  map.addEventListener('zooming', bindRenderCanvas)
  map.addEventListener('moving', bindRenderCanvas)
  map.addEventListener('dragging', bindRenderCanvas)

  renderCanvasNow()
  const bindMouseDown = cMouseDown.bind(polygon)
  const bindMouseMove = cMouseMove.bind(polygon)
  const bindMouseUp = cMouseUp.bind(polygon)
  const bindContextMenu = function(e) {
    // 右键只命中实点，避免在密集点位里删到看不见的虚点
    cMouseDown.call(polygon, e, true)
    if (typeof polygon.__currentIdx === 'number') {
      const isReal = polygon.__currentIdx % 2 === 0
      if (isReal) {
        // 删除该点
        const pxs = polygon.__pxs[polygon.__currentLineIdx]
        const realIdx = pxs[polygon.__currentIdx].realIdx
        let allPoints = polygon.getPoints().map(transferPoint)
        const isHollow = allPoints.some(point => Array.isArray(point))
        let points = []
        if (isHollow) {
          points = allPoints[polygon.__currentLineIdx]
        } else {
          points = allPoints
        }
        points.splice(realIdx, 1)
        // 直接把整个内环删掉；外层只剩外环时还原为单面多边形格式
        if (isHollow && polygon.__currentLineIdx > 0 && points.length <= innerRingMinPoints) {
          allPoints.splice(polygon.__currentLineIdx, 1)
          if (allPoints.length === 1) {
            allPoints = allPoints[0]
          }
        } else {
          // pxs 是普通 {x, y} 缓存对象，不能用 equals 判断首尾闭合
          const isClosed = pxs.length > 1 && pxs[0].x === pxs[pxs.length - 1].x && pxs[0].y === pxs[pxs.length - 1].y
          if (polygon.__currentIdx === 0 && isClosed) {
            // 首尾点一致，同时更新尾点
            points.pop()
            if(points.length > 0) points.push(points[0].clone())
          }
        }

        polygon.setPath(allPoints)
      }

      map.enableDragging()
      polygon.__currentIdx = null
      polygon.__currentLineIdx = 0
    }
  }
  container.addEventListener('mousedown', bindMouseDown)
  container.addEventListener('mousemove', bindMouseMove)
  container.addEventListener('mouseup', bindMouseUp)
  container.addEventListener('contextmenu', bindContextMenu)
  polygon.__disableEditing = function() {
    // 取消待执行的合并帧，避免销毁后仍重绘已移除的 canvas
    if (renderRafId !== null) {
      cancelAnimationFrame(renderRafId)
      renderRafId = null
    }
    dirty = false
    // 还原 customEdit 里对 setPath 的包装，避免下次编辑在旧包装上再叠一层
    if (polygon.__originSetPath) {
      polygon.setPath = polygon.__originSetPath
      polygon.__originSetPath = undefined
    }

    // 替身多边形 drawPolygon 从不上地图、不会被 removeOverlay 触发 decontrol，
    // 需显式 dispose 从 BaseClass 实例表 C 摘除，否则永久滞留 C
    if (drawPolygon && typeof drawPolygon.dispose === 'function') {
      drawPolygon.dispose()
    }

    polygon.__disableEditing = undefined
    polygon.__canvas = undefined
    polygon.__pxs = undefined
    polygon.__pxLod = undefined
    polygon.__llCache = undefined
    polygon.__pxCache = undefined
    polygon.__drawPolygon = undefined
    polygon.__polyOptions = undefined
    polygon.__renderCanvasNow = undefined
    polygon.__currentIdx = null
    polygon.__currentLineIdx = 0
    container.removeChild(canvas)
    map.removeEventListener('zooming', bindRenderCanvas)
    map.removeEventListener('moving', bindRenderCanvas)
    map.removeEventListener('dragging', bindRenderCanvas)
    container.removeEventListener('mousedown', bindMouseDown)
    container.removeEventListener('mousemove', bindMouseMove)
    container.removeEventListener('mouseup', bindMouseUp)
    container.removeEventListener('contextmenu', bindContextMenu)
  }
}

let forceCustom = false
let minPointCounts = 100

if (window.BMapGL && window.BMapGL.Polygon) {
  const originEnEdit = BMapGL.Polygon.prototype.enableEditing
  
  BMapGL.Polygon.prototype.enableEditing = function(forceOrigin = false) {
    const points = this.getPath()
    if (this.points.length < 2) return

    if (!forceOrigin && (forceCustom || points.length > minPointCounts)) {
      customEdit(this)
    } else {
      originEnEdit.call(this)
    }
  }
  
  const originDisEdit = BMapGL.Polygon.prototype.disableEditing
  
  BMapGL.Polygon.prototype.disableEditing = function() {
    if (this.__disableEditing) {
      this.__disableEditing()
    } else {
      originDisEdit.call(this)
    }
  }
}


export const setDefaultOptions = opts => {
  pointSize = opts.pointSize || 6
  forceCustom = opts.forceCustom || false
  minPointCounts = opts.minPointCounts || 100
  // 层级碰撞避让：缩放小于 fullZoom 时按避让间距抽稀控制点
  if (typeof opts.pointCollisionGap === 'number') pointCollisionGap = opts.pointCollisionGap
  if (typeof opts.pointLodFullZoom === 'number') pointLodFullZoom = opts.pointLodFullZoom
  if (typeof opts.pointLodMinVisible === 'number') pointLodMinVisible = opts.pointLodMinVisible
  if (typeof opts.innerRingMinPoints === 'number') innerRingMinPoints = opts.innerRingMinPoints
}
