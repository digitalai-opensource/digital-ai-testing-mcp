describe('LocalAndroidTest', () => {
    it('[TEST_METHOD]', myTest)
 })
 // Explicit wait: resolve the element and wait until it is displayed (waitforTimeout in wdio.conf.js) before acting.
 async function find(selector) {
   const el = await $(selector);
   await el.waitForDisplayed();
   return el;
 }
 async function myTest() {
   // [BEGIN_DEMO_STEPS]
   // Use case: log in to the ExperiBank sample app and send a payment to Switzerland.
   // Expected outcome: the payment is confirmed and the app is back on its home screen.
   const username = await find('id=com.experitest.ExperiBank:id/usernameTextField');
   await username.setValue('company');  // Enter the user name -> expect: the field holds it
   const password = await find('id=com.experitest.ExperiBank:id/passwordTextField');
   await password.setValue('company');  // Enter the password (the report records typed text: use a test-only account) -> expect: the field holds it
   const loginButton = await find('id=com.experitest.ExperiBank:id/loginButton');
   await loginButton.click();  // Log in -> expect: the home screen with Make Payment
   const makePaymentButton = await find('id=com.experitest.ExperiBank:id/makePaymentButton');
   await makePaymentButton.click();  // Open Make Payment -> expect: the payment form
   const phoneNumber = await find('id=com.experitest.ExperiBank:id/phoneTextField');
   await phoneNumber.setValue('0541234567');  // Enter the phone number -> expect: the field holds it
   const name = await find('id=com.experitest.ExperiBank:id/nameTextField');
   await name.setValue('Jon Snow');  // Enter the payee name -> expect: the field holds it
   const amount = await find('id=com.experitest.ExperiBank:id/amountTextField');
   await amount.setValue('50');  // Enter the amount -> expect: the field holds it
   const countryButton = await find('id=com.experitest.ExperiBank:id/countryButton');
   await countryButton.click();  // Open the country list -> expect: the list of countries
   const country = await find('//*[@text="Switzerland"]');
   await country.click();  // Pick Switzerland -> expect: the form shows Switzerland
   const sendPaymentButton = await find('id=com.experitest.ExperiBank:id/sendPaymentButton');
   await sendPaymentButton.click();  // Send the payment -> expect: a confirmation dialog
   const yesButton = await find('id=android:id/button1');
   await yesButton.click();  // Confirm the payment -> expect: back on the home screen
   // [END_DEMO_STEPS]
 }
 