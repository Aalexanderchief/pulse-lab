import { json, newChallenge } from '../server/core.js'

export default {
  fetch(): Response {
    return json(newChallenge())
  },
}
