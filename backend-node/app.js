require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const mongoose = require('mongoose');
const routeRouter = require('./routes/route');
const path = require('path');
const ejsMate = require('ejs-mate');
const app = express();
const singleRouteRouter = require('./routes/singleroute');
const resultrouteRouter = require('./routes/resultroute');
const chargerouteRouter = require('./routes/chargeroute');
const weatherRouter = require('./routes/weather');

app.use(express.static(path.join(__dirname, "public")));
app.set("views",path.join(__dirname, "views"));
app.set("view engine" , "ejs");
app.use(express.urlencoded({extended:true}));
app.engine('ejs', ejsMate);

mongoose.connect(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/routeopt', {
  useNewUrlParser: true, useUnifiedTopology: true
}).then(()=>console.log('Mongo connected')).catch(e=>console.log('Mongo error',e));

app.get("/", (req, res) => {
  res.render("index.ejs", { route: null });  // FIXED
});

app.use('/', singleRouteRouter);
app.use('/optimal',resultrouteRouter);
app.use('/charging',chargerouteRouter);
app.use('/weather',weatherRouter);
// app.use('/api', routeRouter);



const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> console.log(`Server listening on http://localhost:${PORT}`));
