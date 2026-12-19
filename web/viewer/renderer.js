'use strict'

const THREE = require('three')

// This file only paints the scene. It has no conversion logic or bot controls.
window.createPanelWorld = async function createPanelWorld(container, onError, onGeometry, signal) {
  const atlas = await fetch('/viewer-assets/atlas.png', { signal })
  if (!atlas.ok) throw Object.assign(new Error('Missing texture atlas'), { status: atlas.status })
  const bitmap = await createImageBitmap(await atlas.blob())
  let renderer
  try {
    signal.throwIfAborted()
    renderer = new THREE.WebGLRenderer({ antialias: false })
  } catch (error) {
    bitmap.close()
    throw error
  }
  let worker
  const scene = new THREE.Scene()
  scene.background = new THREE.Color(0xa7cded)
  scene.add(new THREE.AmbientLight(0xcccccc))
  const sun = new THREE.DirectionalLight(0xffffff, 0.5)
  sun.position.set(1, 1, 0.5).normalize()
  scene.add(sun)
  const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 96)
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, transparent: true, alphaTest: 0.1 })
  const meshes = new Map()
  const columns = new Map()
  let revision = 0
  let generation = 0
  let raf = null
  let disposed = false
  let deliverySequence = 0
  let pendingDelivery = null

  function draw() {
    if (disposed || raf !== null) return
    raf = requestAnimationFrame(() => {
      raf = null
      renderer.render(scene, camera)
    })
  }

  function resize() {
    const width = container.clientWidth || 1
    const height = container.clientHeight || 1
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5))
    // Do not set inline styles; use the panel's existing CSP.
    renderer.setSize(width, height, false)
    draw()
  }
  const observer = new ResizeObserver(resize)

  function remove(key) {
    const mesh = meshes.get(key)
    if (!mesh) return
    scene.remove(mesh)
    mesh.geometry.dispose()
    meshes.delete(key)
  }

  function finishDelivery(error) {
    if (!pendingDelivery) return
    const { timer, resolve, reject } = pendingDelivery
    pendingDelivery = null
    clearTimeout(timer)
    if (error) reject(error)
    else resolve()
  }

  function close() {
    if (disposed) return
    disposed = true
    signal.removeEventListener('abort', close)
    finishDelivery(new Error('Viewer closed'))
    observer.disconnect()
    worker?.terminate()
    if (raf !== null) cancelAnimationFrame(raf)
    for (const key of meshes.keys()) remove(key)
    material.map?.dispose()
    bitmap.close()
    material.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
    renderer.domElement.remove()
  }

  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    worker = new Worker('/viewer-assets/worker.js')
    const texture = new THREE.Texture(bitmap)
    texture.needsUpdate = true
    texture.magFilter = THREE.NearestFilter
    texture.minFilter = THREE.NearestFilter
    texture.flipY = false
    material.map = texture
    material.needsUpdate = true
  } catch (error) {
    close()
    throw error
  }
  worker.onmessage = ({ data }) => {
    if (disposed) return
    if (data.delivered !== undefined) {
      if (pendingDelivery?.id === data.delivered) finishDelivery(data.error ? new Error('Could not process view update') : null)
      return
    }
    try {
      if (data.generation !== generation) return
      if (data.error) return onError()
      if (columns.get(`${data.x},${data.z}`) !== data.revision) return
      remove(data.key)
      const { geometry } = data
      if (geometry.indices.length) {
        const buffer = new THREE.BufferGeometry()
        for (const [name, values, size] of [['position', geometry.positions, 3], ['normal', geometry.normals, 3], ['color', geometry.colors, 3], ['uv', geometry.uvs, 2]]) {
          buffer.setAttribute(name, new THREE.BufferAttribute(values, size))
        }
        buffer.setIndex(new THREE.BufferAttribute(geometry.indices, 1))
        const mesh = new THREE.Mesh(buffer, material)
        mesh.position.set(geometry.sx, geometry.sy, geometry.sz)
        meshes.set(data.key, mesh)
        scene.add(mesh)
      }
      draw()
      onGeometry()
    } catch {
      onError()
    } finally {
      if (!disposed && data.geometryId !== undefined) worker.postMessage({ geometryDone: data.geometryId })
    }
  }
  worker.onerror = onError
  renderer.domElement.addEventListener('webglcontextlost', () => { if (!disposed) onError() })
  renderer.domElement.setAttribute('aria-label', 'First-person view of the bot')
  container.replaceChildren(renderer.domElement)
  observer.observe(container)
  resize()

  function push(frame) {
    if (frame.type === 'camera') {
      camera.position.set(frame.x, frame.y, frame.z)
      camera.rotation.set(frame.pitch, frame.yaw, 0, 'ZYX')
      draw()
      return
    }
    if (frame.type === 'reset') {
      generation++
      columns.clear()
      for (const key of meshes.keys()) remove(key)
      draw()
    } else if (frame.type === 'chunk') {
      columns.set(`${frame.x},${frame.z}`, ++revision)
    } else if (frame.type === 'unload') {
      columns.delete(`${frame.x},${frame.z}`)
      for (const key of meshes.keys()) {
        const [x, , z] = key.split(',')
        if (Number(x) === frame.x && Number(z) === frame.z) remove(key)
      }
      draw()
    } else if (frame.type !== 'blocks') return
    // Acknowledge each update before reading another network frame. A slow
    // worker pushes back on the stream; it can't build an unbounded queue.
    if (pendingDelivery || disposed) throw new Error('Viewer update already pending')
    return new Promise((resolve, reject) => {
      const id = ++deliverySequence
      const timer = setTimeout(() => finishDelivery(new Error('Viewer worker timed out')), frame.type === 'reset' ? 15000 : 4000)
      pendingDelivery = { id, timer, resolve, reject }
      try { worker.postMessage({ generation, frame, revision, delivered: id }) } catch (error) { finishDelivery(error) }
    })
  }
  return { push, close }
}
