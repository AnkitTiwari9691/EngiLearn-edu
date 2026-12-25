# EngiLearn

EngiLearn is an engineering learning platform for students, teachers, and administrators. It brings course resources, question-paper practice, video lessons, study tools, and classroom management into one web app.

**Live site:** [engilearn-edu.online](https://www.engilearn-edu.online/)

## What’s included

- Branch, semester, and subject browsing with course resources
- RGPV previous-year question papers and repeated-question practice
- Curated and subscriber video libraries
- Timed CBT practice with MCQ import, timers, question navigation, focus alerts, and review
- AI study tools and the Tool Hub
- Student, teacher, and administrator dashboards
- Assignments, notifications, profile management, and access controls
- Responsive light and dark themes

## Project layout

```text
api/             Vercel API entry point
backend/         Express API and backend configuration
frontend/        Website pages, assets, and static content
scripts/         Project maintenance scripts
tests/           Automated checks and load-test files
vercel.json      Vercel routing and deployment configuration
```

The frontend is plain HTML, CSS, and JavaScript. The backend uses Node.js and Express, with MongoDB for persistent data. Vercel serves the frontend and the API functions.

## Run locally

Requirements: Node.js and npm. MongoDB Atlas or a local MongoDB instance is needed for persistent application data.

1. Install dependencies from the project root:

   ```bash
   npm install
   ```

2. Create a local `.env` file and set the required backend values. Keep this file private and out of Git.

   ```env
   PORT=5000
   NODE_ENV=development
   MONGO_URI=mongodb+srv://<user>:<password>@<cluster>/<database>
   JWT_SECRET=<long-random-secret>
   REFRESH_TOKEN_SECRET=<different-long-random-secret>
   ```

3. Start the app:

   ```bash
   npm start
   ```

4. Open [http://localhost:5000](http://localhost:5000).

`npm run dev` starts the same local server. For email OTP, configure the email provider values such as `EMAIL_USER`, `EMAIL_PASS`, and `EMAIL_FROM`. For SMS OTP, configure the credentials for the selected SMS provider. Razorpay checkout requires the appropriate `RAZORPAY_*` values. Do not commit real credentials.

## Deployment

The repository includes `vercel.json`, which sets `frontend/` as the static output directory, routes `/api/*` to the API entry point, and defines application page rewrites. Connect the repository to Vercel and configure production secrets in the Vercel project’s environment settings.

## Project notes

- Local development notes: [AUTH_SETUP.md](AUTH_SETUP.md)
- OTP production guidance: [OTP_AUTH_PRODUCTION_GUIDE.md](OTP_AUTH_PRODUCTION_GUIDE.md)
- Scaling notes: [SCALING.md](SCALING.md)
- Load testing guide: [PERFORMANCE_100K_GUIDE.md](PERFORMANCE_100K_GUIDE.md)
- The root `package.json` contains available local and maintenance scripts.

## License

EngiLearn uses a custom proprietary license. All rights are reserved; see [LICENSE](LICENSE) for the terms.
