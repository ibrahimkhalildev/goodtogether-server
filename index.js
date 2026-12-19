import express from 'express'
import cors from 'cors'

const PORT = process.env.PORT || 5000

const app = express()
app.use(cors())
app.use(express.json())

app.get('/', (req, res) => {
  res.send('Welcome to the GoodTogether API!')
})

app.get('/test_api', (req, res) => {
  res.json({ message: 'API is working!' })
})

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`)
})
