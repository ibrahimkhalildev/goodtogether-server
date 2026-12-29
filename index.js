import express from 'express'
import cors from 'cors'
import { MongoClient, ObjectId } from 'mongodb'
import 'dotenv/config'

const PORT = process.env.PORT || 5000
const DB_NAME = process.env.DB_NAME || 'goodtogether'
const EVENTS_COLLECTION = 'events'

const app = express()
app.use(cors({ origin: true, credentials: true }))
app.use(express.json())

let client = null
let clientPromise = null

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
      .then((connectedClient) => {
        console.log('Server successfully connected to MongoDB!')
        return connectedClient
      })
      .catch((err) => {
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

function validateAndNormalizeEvent (body) {
  const payload = body && typeof body === 'object' ? body : {}

  const title = String(payload.title ?? payload.eventTitle ?? '').trim()
  const eventType = String(payload.eventType ?? payload.type ?? payload.category ?? '').trim()
  const rawDate = payload.eventDate ?? payload.date
  const location = String(payload.location ?? payload.venue ?? '').trim()
  const thumbnailUrl = String(
    payload.thumbnailUrl ?? payload.thumbnail ?? payload.imageUrl ?? payload.image ?? ''
  ).trim()
  const description = String(payload.description ?? payload.eventDescription ?? '').trim()
  const organizer =
    payload.organizer && typeof payload.organizer === 'object' ? payload.organizer : {}
  const creatorEmail = String(
    payload.creatorEmail ??
      payload.organizerEmail ??
      organizer.email ??
      payload.email ??
      ''
  )
    .trim()
    .toLowerCase()
  const creatorName = String(
    payload.creatorName ?? payload.organizerName ?? organizer.name ?? ''
  ).trim()
  const creatorPhoto = String(
    payload.creatorPhoto ??
      payload.creatorImage ??
      payload.organizerPhoto ??
      payload.organizerImage ??
      organizer.photo ??
      organizer.image ??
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

  if (!creatorEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(creatorEmail)) {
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
      createdAt: now,
      updatedAt: now
    }
  }
}

function isValidObjectId (id) {
  return typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id) && ObjectId.isValid(id)
}

function hasAnyKey (obj, keys) {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(obj, key))
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function extractRequesterEmail (body, query) {
  const payload = body && typeof body === 'object' ? body : {}
  const organizer =
    payload.organizer && typeof payload.organizer === 'object' ? payload.organizer : {}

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
    ? payload.creatorEmail ?? payload.organizerEmail ?? organizer.email ?? payload.email
    : queryEmail

  return {
    provided: true,
    email: String(rawEmail ?? '').trim().toLowerCase()
  }
}

function validateAndNormalizeEventUpdate (body, { partial = false } = {}) {
  const payload = body && typeof body === 'object' ? body : {}
  const organizer =
    payload.organizer && typeof payload.organizer === 'object' ? payload.organizer : {}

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

  if (!partial || hasAnyKey(payload, ['thumbnailUrl', 'thumbnail', 'imageUrl', 'image'])) {
    const thumbnailUrl = String(
      payload.thumbnailUrl ?? payload.thumbnail ?? payload.imageUrl ?? payload.image ?? ''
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
    hasAnyKey(payload, ['creatorPhoto', 'creatorImage', 'organizerPhoto', 'organizerImage']) ||
    hasAnyKey(organizer, ['photo', 'image'])
  ) {
    const creatorPhoto = String(
      payload.creatorPhoto ??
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

function escapeRegex (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function getQueryString (value) {
  return typeof value === 'string' ? value.trim() : ''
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
    filter.eventDate = { $gte: new Date() }
  }

  return filter
}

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

async function handleUpdateEvent (req, res, { partial }) {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const requester = extractRequesterEmail(req.body, req.query)
    const { updates, errors, empty } = validateAndNormalizeEventUpdate(req.body, {
      partial
    })

    if (requester.provided && (!requester.email || !EMAIL_REGEX.test(requester.email))) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: {
          ...(errors || {}),
          creatorEmail: 'A valid creator email is required.'
        }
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

    if (requester.provided && existingEvent.creatorEmail !== requester.email) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to update this event'
      })
    }

    const updateFilter = requester.provided
      ? { _id: objectId, creatorEmail: requester.email }
      : { _id: objectId }

    const updatedEvent = await eventsCollection.findOneAndUpdate(
      updateFilter,
      { $set: updates },
      { returnDocument: 'after' }
    )

    if (!updatedEvent) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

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

app.put('/events/:id', (req, res) => handleUpdateEvent(req, res, { partial: false }))
app.patch('/events/:id', (req, res) => handleUpdateEvent(req, res, { partial: true }))

app.delete('/events/:id', async (req, res) => {
  try {
    const { id } = req.params
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid event ID'
      })
    }

    const requester = extractRequesterEmail(req.body, req.query)
    if (requester.provided && (!requester.email || !EMAIL_REGEX.test(requester.email))) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: {
          creatorEmail: 'A valid creator email is required.'
        }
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

    if (requester.provided && existingEvent.creatorEmail !== requester.email) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to delete this event'
      })
    }

    const deleteFilter = requester.provided
      ? { _id: objectId, creatorEmail: requester.email }
      : { _id: objectId }

    const result = await eventsCollection.deleteOne(deleteFilter)

    if (result.deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Event not found'
      })
    }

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

app.post('/events', async (req, res) => {
  try {
    const { event, errors } = validateAndNormalizeEvent(req.body)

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

app.get('/', (req, res) => {
  res.send('Welcome to the GoodTogether Project Server!')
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
  connectToMongoDB().catch((err) => {
    console.error('Initial MongoDB connection failed:', err.message)
  })

  app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`)
  })
}

export default app
