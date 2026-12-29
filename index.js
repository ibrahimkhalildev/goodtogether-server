import express from 'express'
import cors from 'cors'
import { MongoClient } from 'mongodb'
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

app.get('/test_api', (req, res) => {
  res.json({ message: 'API is working!' })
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
