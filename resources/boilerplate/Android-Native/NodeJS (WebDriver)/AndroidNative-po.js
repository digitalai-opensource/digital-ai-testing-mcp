const LoginScreen = require('../screenobjects/LoginScreen');

describe('LocalAndroidTest', () => {
    it('[TEST_METHOD]', myTest)
 })
 async function myTest() {
   // [BEGIN_DEMO_STEPS]
   // Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
   // Expected outcome: the payment is confirmed and the app is back on its home screen.
   const dashboard = await new LoginScreen().login('company', 'company');
   const payment = await dashboard.makePayment();
   await payment.fillPayment('0541234567', 'Jon Snow', '50', 'Switzerland');
   await payment.sendAndConfirm();
   // [END_DEMO_STEPS]
 }
