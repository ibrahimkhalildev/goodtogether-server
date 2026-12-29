import express from 'express'
import cors from 'cors'
import { MongoClient, ObjectId } from 'mongodb'
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from 'jose'
import 'dotenv/config'

const PORT = process.env.PORT || 5000
const DB_NAME = process.env.DB_NAME || 'goodtogether'
const AUTH_DB_NAME = process.env.AUTH_DB_NAME || DB_NAME
const EVENTS_COLLECTION = 'events'
const JOINED_EVENTS_COLLECTION = 'joined_events'
const JWKS_COLLECTION = 'jwks'
const VALID_JOIN_ROLES = new Set(['Volunteer', 'Donor', 'Support'])
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const DEFAULT_CLIENT_URL = 'https://goodtogether-uppercodes.vercel.app'
const DEFAULT_SERVER_URL = 'https://goodtogether-server.vercel.app'
const CLIENT_URL = (process.env.CLIENT_URL || DEFAULT_CLIENT_URL).replace(
  /\/+$/,
  ''
)
const SERVER_URL = (process.env.SERVER_URL || DEFAULT_SERVER_URL).replace(
  /\/+$/,
  ''
)

const ALLOWED_JWT_ISSUERS = Array.from(
  new Set(
    [
      CLIENT_URL,
      DEFAULT_CLIENT_URL,
      'http://localhost:3000',
      ...(process.env.JWT_ISSUERS
        ? process.env.JWT_ISSUERS.split(',').map(v =>
            v.trim().replace(/\/+$/, '')
          )
        : [])
    ].filter(Boolean)
  )
)

const ALLOWED_JWT_AUDIENCES = Array.from(
  new Set(
    [
      ...ALLOWED_JWT_ISSUERS,
      SERVER_URL,
      DEFAULT_SERVER_URL,
      'http://localhost:5000',
      ...(process.env.JWT_AUDIENCES
        ? process.env.JWT_AUDIENCES.split(',').map(v =>
            v.trim().replace(/\/+$/, '')
          )
        : [])
    ].filter(Boolean)
  )
)

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000
const JWKS_GRACE_PERIOD_MS = 30 * 24 * 60 * 60 * 1000

const app = express()
app.use(
  cors({
    origin: true,
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization']
  })
)
app.use(express.json())

let client = null
let clientPromise = null
let joinedIndexPromise = null
let localJwksCache = { jwks: null, fetchedAt: 0 }
let remoteJwks = null

export async function connectToMongoDB () {
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI environment variable is not set')
  }

  if (!client) {
    client = new MongoClient(process.env.MONGO_URI)
  }

  if (!clientPromise) {
    clientPromise = client
      .connect()
      .then(connectedClient => {
        console.log('Server successfully connected to MongoDB!')
        return connectedClient
      })
      .catch(err => {
        clientPromise = null
        throw err
      })
  }

  return clientPromise
}

async function getEventsCollection () {
  const connectedClient = await connectToMongoDB()
  return connectedClient.db(DB_NAME).collection(EVENTS_COLLECTION)
}

async function getJoinedEventsCollection () {
  const connectedClient = await connectToMongoDB()
  const collection = connectedClient
    .db(DB_NAME)
    .collection(JOINED_EVENTS_COLLECTION)

  if (!joinedIndexPromise) {
    joinedIndexPromise = collection
      .createIndex(
        { eventId: 1, userEmail: 1 },
        { unique: true, name: 'unique_event_user_join' }
      )
      .catch(err => {
        joinedIndexPromise = null
        console.error('Failed to ensure joined_events index:', err)
      })
  }

  await joinedIndexPromise
  return collection
}

// ---------------------------------------------------------------------------
// Better Auth JWT Verification (MongoDB JWKS + Remote JWKS Fallback)
// ---------------------------------------------------------------------------

function resolveJwkAlgorithm (doc, parsedKey) {
  if (doc.alg) return doc.alg
  if (parsedKey.kty === 'RSA') return 'RS256'
  if (parsedKey.crv === 'Ed25519') return 'EdDSA'
  if (parsedKey.crv === 'P-256') return 'ES256'
  if (parsedKey.crv === 'P-521') return 'ES512'
  return 'RS256'
}

async function getMongoJwks ({ forceRefresh = false } = {}) {
  const now = Date.now()
  if (
    !forceRefresh &&
    localJwksCache.jwks &&
    now - localJwksCache.fetchedAt < JWKS_CACHE_TTL_MS
  ) {
    return localJwksCache.jwks
  }

  try {
    const connectedClient = await connectToMongoDB()
    const docs = await connectedClient
      .db(AUTH_DB_NAME)
      .collection(JWKS_COLLECTION)
      .find({})
      .toArray()

    const keys = []
    for (const doc of docs) {
      if (!doc?.publicKey) continue
      if (doc.expiresAt) {
        const expMs = new Date(doc.expiresAt).getTime()
        if (!Number.isNaN(expMs) && expMs + JWKS_GRACE_PERIOD_MS <= now) {
          continue
        }
      }

      try {
        const parsedKey =
          typeof doc.publicKey === 'string'
            ? JSON.parse(doc.publicKey)
            : doc.publicKey
        const kid = String(doc.id ?? doc._id ?? '').trim()
        if (!kid || !parsedKey || typeof parsedKey !== 'object') continue

        keys.push({
          ...parsedKey,
          alg: resolveJwkAlgorithm(doc, parsedKey),
          kid
        })
      } catch {
        // Skip malformed JWK entries.
      }
    }

    if (keys.length === 0) {
      localJwksCache = { jwks: null, fetchedAt: now }
      return null
    }

    const jwks = createLocalJWKSet({ keys })
    localJwksCache = { jwks, fetchedAt: now }
    return jwks
  } catch (err) {
    console.error('Failed to load JWKS from MongoDB:', err.message)
    return null
  }
}

function getRemoteJwks () {
  if (!remoteJwks) {
    remoteJwks = createRemoteJWKSet(new URL(`${CLIENT_URL}/api/auth/jwks`))
  }
  return remoteJwks
}

async function verifyJwtWithFallback (token) {
  const verifyOptions = {
    issuer: ALLOWED_JWT_ISSUERS,
    audience: ALLOWED_JWT_AUDIENCES
  }

  // 1. Primary: verify against MongoDB `jwks` collection (works for both localhost & Vercel).
  const cachedJwks = await getMongoJwks({ forceRefresh: false })
  if (cachedJwks) {
    try {
      return await jwtVerify(token, cachedJwks, verifyOptions)
    } catch (err) {
      if (err?.code === 'ERR_JWKS_NO_MATCHING_KEY') {
        const refreshedJwks = await getMongoJwks({ forceRefresh: true })
        if (refreshedJwks) {
          try {
            return await jwtVerify(token, refreshedJwks, verifyOptions)
          } catch (retryErr) {
            if (retryErr?.code !== 'ERR_JWKS_NO_MATCHING_KEY') {
              throw retryErr
            }
          }
        }
      } else {
        throw err
      }
    }
  } else {
    const freshJwks = await getMongoJwks({ forceRefresh: true })
    if (freshJwks) {
      try {
        return await jwtVerify(token, freshJwks, verifyOptions)
      } catch (err) {
        if (err?.code !== 'ERR_JWKS_NO_MATCHING_KEY') {
          throw err
        }
      }
    }
  }

  // 2. Fallback: verify via Better Auth remote JWKS endpoint (`${CLIENT_URL}/api/auth/jwks`).
  return jwtVerify(token, getRemoteJwks(), verifyOptions)
}

async function verifyBetterAuthJwt (req, res, next) {
  const authHeader = String(req.headers.authorization || '').trim()
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Missing Bearer token.'
    })
  }

  const token = authHeader.slice(7).trim()
  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Empty Bearer token.'
    })
  }

  try {
    const { payload } = await verifyJwtWithFallback(token)
    const email = String(payload.email ?? '')
      .trim()
      .toLowerCase()

    if (!email || !EMAIL_REGEX.test(email)) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authentication token payload.'
      })
    }

    req.authUser = {
      id: String(payload.id ?? payload.sub ?? '').trim(),
      email,
      name: String(payload.name ?? '').trim(),
      image: typeof payload.image === 'string' ? payload.image.trim() : ''
    }

    return next()
  } catch (err) {
    const expired = err?.code === 'ERR_JWT_EXPIRED'
    return res.status(401).json({
      success: false,
      message: expired
        ? 'Your session token has expired. Please sign in again.'
        : 'Invalid authentication token.'
    })
  }
}

// ---------------------------------------------------------------------------
// Helpers & Validation
// ---------------------------------------------------------------------------

function isValidHttpUrl (value) {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function parseEventDate (value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null
  }

  const trimmed = typeof value === 'string' ? value.trim() : value
  if (trimmed === '') {
    return null
  }

  if (typeof trimmed === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [year, month, day] = trimmed.split('-').map(Number)
    const utcDate = new Date(Date.UTC(year, month - 1, day))
    if (
      utcDate.getUTCFullYear() !== year ||
      utcDate.getUTCMonth() !== month - 1 ||
      utcDate.getUTCDate() !== day
    ) {
      return null
    }
    return utcDate
  }

  const parsed = new Date(trimmed)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function isEventJoinClosed (eventDateValue) {
  const parsed =
    eventDateValue instanceof Date ? eventDateValue : new Date(eventDateValue)
  if (Number.isNaN(parsed.getTime())) return true
  // Keep registration open through the scheduled calendar day across timezones.
  return parsed.getTime() + 24 * 60 * 60 * 1000 < Date.now()
}

function buildEventSnapshot (eventDoc) {
  return {
    _id: eventDoc._id,
    title: eventDoc.title,
    eventType: eventDoc.eventType,
    eventDate: eventDoc.eventDate,
    location: eventDoc.location,
    thumbnailUrl: eventDoc.thumbnailUrl,
    description: eventDoc.description,
    creatorEmail: eventDoc.creatorEmail,
    creatorName: eventDoc.creatorName ?? null,
    creatorPhoto: eventDoc.creatorPhoto ?? null,
    createdAt: eventDoc.createdAt ?? null
  }
}

function validateAndNormalizeEvent (body, authUser) {
  const payload = body && typeof body === 'object' ? body : {}

  const title = String(payload.title ?? payload.eventTitle ?? '').trim()
  const eventType = String(
    payload.eventType ?? payload.type ?? payload.category ?? ''
  ).trim()
  const rawDate = payload.eventDate ?? payload.date
  const location = String(payload.location ?? payload.venue ?? '').trim()
  const thumbnailUrl = String(
    payload.thumbnailUrl ??
      payload.thumbnail ??
      payload.imageUrl ??
      payload.image ??
      ''
  ).trim()
  const description = String(
    payload.description ?? payload.eventDescription ?? ''
  ).trim()
  const organizer =
    payload.organizer && typeof payload.organizer === 'object'
      ? payload.organizer
      : {}
  const creatorEmail = (
    authUser?.email ||
    String(
      payload.creatorEmail ??
        payload.organizerEmail ??
        organizer.email ??
        payload.email ??
        ''
    )
  )
    .trim()
    .toLowerCase()
  const creatorName = String(
    payload.creatorName ??
      payload.organizerName ??
      organizer.name ??
      authUser?.name ??
      ''
  ).trim()
  const creatorPhoto = String(
    payload.creatorPhoto ??
      payload.creatorPhotoURL ??
      payload.creatorImage ??
      payload.organizerPhoto ??
      payload.organizerImage ??
      organizer.photo ??
      organizer.image ??
      authUser?.image ??
      ''
  ).trim()

  const errors = {}

  if (title.length < 5) {
    errors.title = 'Event title must be at least 5 characters.'
  }

  if (!eventType) {
    errors.eventType = 'Event type is required.'
  }

  const eventDate = parseEventDate(rawDate)
  if (!eventDate) {
    errors.eventDate = 'A valid event date is required.'
  } else if (eventDate.getTime() <= Date.now()) {
    errors.eventDate = 'Event date must be in the future.'
  }

  if (!location) {
    errors.location = 'Location / venue is required.'
  }

  if (!thumbnailUrl || !isValidHttpUrl(thumbnailUrl)) {
    errors.thumbnailUrl = 'A valid http(s) thumbnail image URL is required.'
  }

  if (description.length < 20) {
    errors.description = 'Event description must be at least 20 characters.'
  } else if (description.length > 1500) {
    errors.description = 'Event description cannot exceed 1500 characters.'
  }

  if (!creatorEmail || !EMAIL_REGEX.test(creatorEmail)) {
    errors.creatorEmail = 'A valid creator email is required.'
  }

  if (Object.keys(errors).length > 0) {
    return { errors }
  }

  const now = new Date()
  return {
    event: {
      title,
      eventType,
      eventDate,
      location,
      thumbnailUrl,
      description,
      creatorEmail,
      creatorName: creatorName || null,
      creatorPhoto: creatorPhoto || null,
      participantsCount: 0,
      createdAt: now,
      updatedAt: now
    }
  }
}

function isValidObjectId (id) {
  return (
    typeof id === 'string' &&
    /^[a-fA-F0-9]{24}$/.test(id) &&
    ObjectId.isValid(id)
  )
}

function hasAnyKey (obj, keys) {
  return keys.some(key => Object.prototype.hasOwnProperty.call(obj, key))
}

function escapeRegex (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function getQueryString (value) {
  return typeof value === 'string' ? value.trim() : ''
}

function extractRequesterEmail (body, query) {
  const payload = body && typeof body === 'object' ? body : {}
  const organizer =
    payload.organizer && typeof payload.organizer === 'object'
      ? payload.organizer
      : {}

  const hasBodyEmail =
    hasAnyKey(payload, ['creatorEmail', 'organizerEmail', 'email']) ||
    hasAnyKey(organizer, ['email'])
  const queryEmail = getQueryString(
    query?.creatorEmail ?? query?.organizerEmail ?? query?.email
  )

  if (!hasBodyEmail && !queryEmail) {
    return { provided: false, email: '' }
  }

  const rawEmail = hasBodyEmail
    ? payload.creatorEmail ??
      payload.organizerEmail ??
      organizer.email ??
      payload.email
    : queryEmail

  return {
    provided: true,
    email: String(rawEmail ?? '')
      .trim()
      .toLowerCase()
  }
}

function extractParticipantEmail (body, query) {
  const payload = body && typeof body === 'object' ? body : {}
  const userObj =
    payload.user && typeof payload.user === 'object' ? payload.user : {}
  const raw =
    payload.userEmail ??
    userObj.email ??
    payload.email ??
    getQueryString(query?.userEmail ?? query?.email)

  return String(raw ?? '')
    .trim()
    .toLowerCase()
}

function validateAndNormalizeEventUpdate (body, { partial = false } = {}) {
  const payload = body && typeof body === 'object' ? body : {}
  const organizer =
    payload.organizer && typeof payload.organizer === 'object'
      ? payload.organizer
      : {}

  const updates = {}
  const errors = {}

  if (!partial || hasAnyKey(payload, ['title', 'eventTitle'])) {
    const title = String(payload.title ?? payload.eventTitle ?? '').trim()
    if (title.length < 5) {
      errors.title = 'Event title must be at least 5 characters.'
    } else {
      updates.title = title
    }
  }

  if (!partial || hasAnyKey(payload, ['eventType', 'type', 'category'])) {
    const eventType = String(
      payload.eventType ?? payload.type ?? payload.category ?? ''
    ).trim()
    if (!eventType) {
      errors.eventType = 'Event type is required.'
    } else {
      updates.eventType = eventType
    }
  }

  if (!partial || hasAnyKey(payload, ['eventDate', 'date'])) {
    const rawDate = payload.eventDate ?? payload.date
    const eventDate = parseEventDate(rawDate)
    if (!eventDate) {
      errors.eventDate = 'A valid event date is required.'
    } else if (eventDate.getTime() <= Date.now()) {
      errors.eventDate = 'Event date must be in the future.'
    } else {
      updates.eventDate = eventDate
    }
  }

  if (!partial || hasAnyKey(payload, ['location', 'venue'])) {
    const location = String(payload.location ?? payload.venue ?? '').trim()
    if (!location) {
      errors.location = 'Location / venue is required.'
    } else {
      updates.location = location
    }
  }

  if (
    !partial ||
    hasAnyKey(payload, ['thumbnailUrl', 'thumbnail', 'imageUrl', 'image'])
  ) {
    const thumbnailUrl = String(
      payload.thumbnailUrl ??
        payload.thumbnail ??
        payload.imageUrl ??
        payload.image ??
        ''
    ).trim()
    if (!thumbnailUrl || !isValidHttpUrl(thumbnailUrl)) {
      errors.thumbnailUrl = 'A valid http(s) thumbnail image URL is required.'
    } else {
      updates.thumbnailUrl = thumbnailUrl
    }
  }

  if (!partial || hasAnyKey(payload, ['description', 'eventDescription'])) {
    const description = String(
      payload.description ?? payload.eventDescription ?? ''
    ).trim()
    if (description.length < 20) {
      errors.description = 'Event description must be at least 20 characters.'
    } else if (description.length > 1500) {
      errors.description = 'Event description cannot exceed 1500 characters.'
    } else {
      updates.description = description
    }
  }

  if (
    hasAnyKey(payload, ['creatorName', 'organizerName']) ||
    hasAnyKey(organizer, ['name'])
  ) {
    const creatorName = String(
      payload.creatorName ?? payload.organizerName ?? organizer.name ?? ''
    ).trim()
    updates.creatorName = creatorName || null
  }

  if (
    hasAnyKey(payload, [
      'creatorPhoto',
      'creatorPhotoURL',
      'creatorImage',
      'organizerPhoto',
      'organizerImage'
    ]) ||
    hasAnyKey(organizer, ['photo', 'image'])
  ) {
    const creatorPhoto = String(
      payload.creatorPhoto ??
        payload.creatorPhotoURL ??
        payload.creatorImage ??
        payload.organizerPhoto ??
        payload.organizerImage ??
        organizer.photo ??
        organizer.image ??
        ''
    ).trim()
    updates.creatorPhoto = creatorPhoto || null
  }

  if (Object.keys(errors).length > 0) {
    return { errors }
  }

  if (Object.keys(updates).length === 0) {
    return { empty: true }
  }

  updates.updatedAt = new Date()
  return { updates }
}

function buildEventsFilter (query = {}) {
  const filter = {}

  const eventType = getQueryString(query.eventType ?? query.type)
  if (eventType && eventType.toLowerCase() !== 'all') {
    filter.eventType = { $regex: `^${escapeRegex(eventType)}$`, $options: 'i' }
  }

  const creatorEmail = getQueryString(
    query.creatorEmail ?? query.organizerEmail ?? query.email
  ).toLowerCase()
  if (creatorEmail) {
    filter.creatorEmail = creatorEmail
  }

  const location = getQueryString(query.location)
  if (location) {
    filter.location = { $regex: escapeRegex(location), $options: 'i' }
  }

  const search = getQueryString(query.search ?? query.q)
  if (search) {
    const pattern = { $regex: escapeRegex(search), $options: 'i' }
    filter.$or = [
      { title: pattern },
      { location: pattern },
      { description: pattern },
      { eventType: pattern }
    ]
  }

  const upcoming = getQueryString(query.upcoming).toLowerCase()
  if (upcoming === 'true') {
    // Keep drives visible through their scheduled calendar day across timezones
    // (consistent with isEventJoinClosed() and client-side upcoming filters).
    filter.eventDate = { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
  }

  return filter
}

// ---------------------------------------------------------------------------
// Public Routes
// ---------------------------------------------------------------------------

app.get('/test_api', (req, res) => {
  res.json({ message: 'API is working!' })
})

app.get('/events', async (req, res) => {
  try {
    const eventsCollection = await getEventsCollection()
    const filter = buildEventsFilter(req.query)

    const sortParam = getQueryString(req.query.sort).toLowerCase()
    const sort =
      sortParam === 'newest'
        ? { createdAt: -1 }
        : sortParam === 'date_desc'
        ? { eventDate: -1, createdAt: -1 }
        : { eventDate: 1, createdAt: -1 }

    let cursor = eventsCollection.find(filter).sort(sort)

    const limitParam = getQueryString(req.query.limit)
    if (limitParam) {
      const parsedLimit = Number.parseInt(limitParam, 10)
      if (!Number.isNaN(parsedLimit) && parsedLimit > 0) {
        cursor = cursor.limit(Math.min(parsedLimit, 100))
      }
    }

    const events = await cursor.toArray()

    return res.status(200).json({
      success: true,
      count: events.length,
      events
    })
  } catch (err) {
    console.error('Error fetching events:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch events'
    })
  }
})

app.get('/events/:id', async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const eventsCollection = await getEventsCollection()
    const event = await eventsCollection.findOne({ _id: new ObjectId(id) })

    if (!event) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

    return res.status(200).json({
      success: true,
      event
    })
  } catch (err) {
    console.error('Error fetching event by ID:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch event'
    })
  }
})

app.get('/events/:id/participants', async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const joinedCollection = await getJoinedEventsCollection()
    const participants = await joinedCollection
      .find(
        { eventId: id },
        {
          projection: {
            _id: 1,
            eventId: 1,
            userName: 1,
            userPhotoURL: 1,
            role: 1,
            joinedAt: 1
          }
        }
      )
      .sort({ joinedAt: -1 })
      .toArray()

    return res.status(200).json({
      success: true,
      count: participants.length,
      participants
    })
  } catch (err) {
    console.error('Error fetching event participants:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch event participants'
    })
  }
})

// ---------------------------------------------------------------------------
// Protected Event CRUD Routes (JWT Required)
// ---------------------------------------------------------------------------

app.post('/events', verifyBetterAuthJwt, async (req, res) => {
  try {
    const authEmail = req.authUser.email
    const requester = extractRequesterEmail(req.body, req.query)

    if (
      requester.provided &&
      requester.email &&
      requester.email !== authEmail
    ) {
      return res.status(403).json({
        success: false,
        message: 'You cannot create an event on behalf of another account.'
      })
    }

    const { event, errors } = validateAndNormalizeEvent(req.body, req.authUser)

    if (errors) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors
      })
    }

    const eventsCollection = await getEventsCollection()
    const result = await eventsCollection.insertOne(event)

    return res.status(201).json({
      success: true,
      message: 'Event created successfully',
      insertedId: result.insertedId,
      event: {
        _id: result.insertedId,
        ...event
      }
    })
  } catch (err) {
    console.error('Error creating event:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to create event'
    })
  }
})

async function handleUpdateEvent (req, res, { partial }) {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const authEmail = req.authUser.email
    const requester = extractRequesterEmail(req.body, req.query)
    const { updates, errors, empty } = validateAndNormalizeEventUpdate(
      req.body,
      { partial }
    )

    if (
      requester.provided &&
      requester.email &&
      requester.email !== authEmail
    ) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to update this event'
      })
    }

    if (errors) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors
      })
    }

    if (empty) {
      return res.status(400).json({
        success: false,
        message: 'At least one updatable event field is required.'
      })
    }

    const objectId = new ObjectId(id)
    const eventsCollection = await getEventsCollection()
    const existingEvent = await eventsCollection.findOne({ _id: objectId })

    if (!existingEvent) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

    const ownerEmail = String(existingEvent.creatorEmail || '')
      .trim()
      .toLowerCase()
    if (ownerEmail !== authEmail) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to update this event'
      })
    }

    const updatedEvent = await eventsCollection.findOneAndUpdate(
      { _id: objectId, creatorEmail: existingEvent.creatorEmail },
      { $set: updates },
      { returnDocument: 'after' }
    )

    if (!updatedEvent) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

    // Keep embedded event snapshots in joined_events in sync.
    const joinedCollection = await getJoinedEventsCollection()
    await joinedCollection.updateMany(
      { eventId: id },
      {
        $set: {
          event: buildEventSnapshot(updatedEvent),
          eventTitle: updatedEvent.title,
          eventType: updatedEvent.eventType,
          eventDate: updatedEvent.eventDate,
          eventLocation: updatedEvent.location,
          eventThumbnailUrl: updatedEvent.thumbnailUrl
        }
      }
    )

    return res.status(200).json({
      success: true,
      message: 'Event updated successfully',
      modifiedCount: 1,
      event: updatedEvent
    })
  } catch (err) {
    console.error('Error updating event:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to update event'
    })
  }
}

app.put('/events/:id', verifyBetterAuthJwt, (req, res) =>
  handleUpdateEvent(req, res, { partial: false })
)
app.patch('/events/:id', verifyBetterAuthJwt, (req, res) =>
  handleUpdateEvent(req, res, { partial: true })
)

app.delete('/events/:id', verifyBetterAuthJwt, async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const authEmail = req.authUser.email
    const requester = extractRequesterEmail(req.body, req.query)
    if (
      requester.provided &&
      requester.email &&
      requester.email !== authEmail
    ) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to delete this event'
      })
    }

    const objectId = new ObjectId(id)
    const eventsCollection = await getEventsCollection()
    const existingEvent = await eventsCollection.findOne({ _id: objectId })

    if (!existingEvent) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

    const ownerEmail = String(existingEvent.creatorEmail || '')
      .trim()
      .toLowerCase()
    if (ownerEmail !== authEmail) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to delete this event'
      })
    }

    const result = await eventsCollection.deleteOne({
      _id: objectId,
      creatorEmail: existingEvent.creatorEmail
    })

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

    // Remove orphaned join records for the deleted event.
    const joinedCollection = await getJoinedEventsCollection()
    await joinedCollection.deleteMany({ eventId: id })

    return res.status(200).json({
      success: true,
      message: 'Event deleted successfully',
      deletedCount: result.deletedCount,
      deletedId: id
    })
  } catch (err) {
    console.error('Error deleting event:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to delete event'
    })
  }
})

// ---------------------------------------------------------------------------
// Protected Join Event & User Joined Events Endpoints (JWT Required)
// ---------------------------------------------------------------------------

app.post('/events/:id/join', verifyBetterAuthJwt, async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const payload = req.body && typeof req.body === 'object' ? req.body : {}
    const userObj =
      payload.user && typeof payload.user === 'object' ? payload.user : {}
    const requestedEmail = extractParticipantEmail(payload, req.query)
    const userEmail = req.authUser.email

    if (requestedEmail && requestedEmail !== userEmail) {
      return res.status(403).json({
        success: false,
        message: 'You can only join an event with your own account.'
      })
    }

    const userName = String(
      payload.userName ??
        userObj.name ??
        payload.name ??
        req.authUser.name ??
        ''
    ).trim()
    const userPhotoURL = String(
      payload.userPhotoURL ??
        payload.userPhoto ??
        userObj.photoURL ??
        userObj.image ??
        payload.photoURL ??
        req.authUser.image ??
        ''
    ).trim()
    const rawRole = String(payload.role ?? 'Volunteer').trim()
    const role = VALID_JOIN_ROLES.has(rawRole) ? rawRole : 'Volunteer'

    const objectId = new ObjectId(id)
    const eventsCollection = await getEventsCollection()
    const existingEvent = await eventsCollection.findOne({ _id: objectId })

    if (!existingEvent) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

    if (isEventJoinClosed(existingEvent.eventDate)) {
      return res.status(400).json({
        success: false,
        message: 'Registration is closed because this event has already passed.'
      })
    }

    const joinedCollection = await getJoinedEventsCollection()
    const existingJoin = await joinedCollection.findOne({
      eventId: id,
      userEmail
    })

    if (existingJoin) {
      return res.status(409).json({
        success: false,
        message: 'You have already joined this event.'
      })
    }

    const now = new Date()
    const joinDocument = {
      eventId: id,
      eventObjectId: objectId,
      event: buildEventSnapshot(existingEvent),
      eventTitle: existingEvent.title,
      eventType: existingEvent.eventType,
      eventDate: existingEvent.eventDate,
      eventLocation: existingEvent.location,
      eventThumbnailUrl: existingEvent.thumbnailUrl,
      userEmail,
      userName: userName || 'Community Volunteer',
      userPhotoURL: userPhotoURL || null,
      role,
      joinedAt: now
    }

    let insertResult
    try {
      insertResult = await joinedCollection.insertOne(joinDocument)
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({
          success: false,
          message: 'You have already joined this event.'
        })
      }
      throw err
    }

    const participantsCount = await joinedCollection.countDocuments({
      eventId: id
    })
    const updatedEvent = await eventsCollection.findOneAndUpdate(
      { _id: objectId },
      { $set: { participantsCount } },
      { returnDocument: 'after' }
    )

    return res.status(201).json({
      success: true,
      message: 'Successfully joined the event',
      insertedId: insertResult.insertedId,
      join: {
        _id: insertResult.insertedId,
        ...joinDocument
      },
      event: updatedEvent ?? { ...existingEvent, participantsCount }
    })
  } catch (err) {
    console.error('Error joining event:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to join event'
    })
  }
})

app.delete('/events/:id/join', verifyBetterAuthJwt, async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const requestedEmail = extractParticipantEmail(req.body, req.query)
    const userEmail = req.authUser.email

    if (requestedEmail && requestedEmail !== userEmail) {
      return res.status(403).json({
        success: false,
        message: 'You can only cancel your own event participation.'
      })
    }

    const joinedCollection = await getJoinedEventsCollection()
    const deleteResult = await joinedCollection.deleteOne({
      eventId: id,
      userEmail
    })

    if (deleteResult.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'You have not joined this event.'
      })
    }

    const participantsCount = await joinedCollection.countDocuments({
      eventId: id
    })
    const eventsCollection = await getEventsCollection()
    const updatedEvent = await eventsCollection.findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: { participantsCount } },
      { returnDocument: 'after' }
    )

    return res.status(200).json({
      success: true,
      message: 'Participation cancelled successfully',
      deletedCount: deleteResult.deletedCount,
      participantsCount,
      event: updatedEvent
    })
  } catch (err) {
    console.error('Error leaving event:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to cancel participation'
    })
  }
})

app.get('/joined-events', verifyBetterAuthJwt, async (req, res) => {
  try {
    const requestedEmail = getQueryString(
      req.query.userEmail ?? req.query.email
    ).toLowerCase()
    const userEmail = req.authUser.email

    if (requestedEmail && requestedEmail !== userEmail) {
      return res.status(403).json({
        success: false,
        message: 'You can only view your own joined events.'
      })
    }

    const eventId = getQueryString(req.query.eventId)
    const filter = { userEmail }

    if (eventId) {
      if (!isValidObjectId(eventId)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid event ID'
        })
      }
      filter.eventId = eventId
    }

    const joinedCollection = await getJoinedEventsCollection()
    const sort = eventId ? { joinedAt: -1 } : { eventDate: 1, joinedAt: -1 }

    const records = await joinedCollection.find(filter).sort(sort).toArray()

    // Hydrate each join record with the latest event document (including live participantsCount).
    const eventIds = [
      ...new Set(
        records.map(item => item.eventId).filter(id => isValidObjectId(id))
      )
    ]

    let eventsById = new Map()
    if (eventIds.length > 0) {
      const eventsCollection = await getEventsCollection()
      const liveEvents = await eventsCollection
        .find({ _id: { $in: eventIds.map(id => new ObjectId(id)) } })
        .toArray()
      eventsById = new Map(liveEvents.map(ev => [String(ev._id), ev]))
    }

    const joinedEvents = records.map(record => ({
      ...record,
      event: eventsById.get(record.eventId) ?? record.event ?? null
    }))

    return res.status(200).json({
      success: true,
      count: joinedEvents.length,
      joinedEvents
    })
  } catch (err) {
    console.error('Error fetching joined events:', err)
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch joined events'
    })
  }
})

app.get('/', (req, res) => {
  res.send('Welcome to the GoodTogether Project Server!')
})

app.use((req, res) => {
  return res.status(404).json({
    success: false,
    message: 'Route not found'
  })
})

app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      message: 'Invalid JSON payload'
    })
  }
  return next(err)
})

if (!process.env.VERCEL) {
  connectToMongoDB().catch(err => {
    console.error('Initial MongoDB connection failed:', err.message)
  })

  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`)
  })
}

export default app
